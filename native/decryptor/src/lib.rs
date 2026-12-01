#![deny(clippy::all)]

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::collections::{HashMap, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use tokio::sync::{oneshot, Semaphore};

const DEFAULT_THREADS: usize = 4;
const DEFAULT_QUEUE: usize = 100;
const DEFAULT_DEADLINE_MS: u64 = 2000;
const DEFAULT_MEMORY_MIB: u64 = 16;
const DEFAULT_MODULES: usize = 8;
const DEFAULT_FUEL: u64 = 40_000_000;
const MAX_WASM_BYTES: usize = 1024 * 1024;
const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const EPOCH_TICK_MS: u64 = 50;

#[cfg(feature = "engine-wasmtime")]
mod native_engine {
    use super::{EPOCH_TICK_MS, ExecLimits, MAX_OUTPUT_BYTES};
    use std::sync::Arc;
    use wasmtime::{Engine, Instance, Module, Store};

    pub const NAME: &str = "wasmtime";

    pub struct Runtime {
        pub engine: Engine,
    }

    struct MemoryLimiter {
        limit_bytes: u64,
    }

    impl wasmtime::ResourceLimiter for MemoryLimiter {
        fn memory_growing(
            &mut self,
            current: usize,
            desired: usize,
            _maximum: Option<usize>,
        ) -> wasmtime::Result<bool> {
            Ok(desired >= current && desired as u64 <= self.limit_bytes)
        }

        fn table_growing(
            &mut self,
            current: usize,
            desired: usize,
            _maximum: Option<usize>,
        ) -> wasmtime::Result<bool> {
            Ok(desired >= current && desired <= 1_000)
        }
    }

    pub fn new_runtime(deadline_ms: u64, _limits: &ExecLimits) -> Result<Runtime, String> {
        let mut config = wasmtime::Config::new();
        config.epoch_interruption(true);
        config.wasm_multi_memory(false);
        let engine = Engine::new(&config).map_err(|e| e.to_string())?;
        let ticker_engine = engine.clone();
        let tick_ms = EPOCH_TICK_MS.clamp(1, deadline_ms);
        std::thread::Builder::new()
            .name("binje-wasm-epoch".into())
            .spawn(move || loop {
                ticker_engine.increment_epoch();
                std::thread::sleep(std::time::Duration::from_millis(tick_ms));
            })
            .map_err(|e| e.to_string())?;
        Ok(Runtime { engine })
    }

    pub struct Compiled {
        pub module: Arc<Module>,
    }

    pub fn compile(engine: &Engine, wasm: &[u8]) -> Result<Compiled, String> {
        let module = Module::new(engine, wasm).map_err(|e| format!("Invalid WebAssembly module: {e}"))?;
        if module.imports().len() > 0 {
            return Err("WebAssembly module must not import host functions.".into());
        }
        Ok(Compiled { module: Arc::new(module) })
    }

    pub fn execute(compiled: &Compiled, input: &[u8], nonce_bytes: usize, limits: &ExecLimits) -> Result<Vec<u8>, String> {
        let mut store: Store<MemoryLimiter> = Store::new(
            compiled.module.engine(),
            MemoryLimiter { limit_bytes: limits.memory_mib * 1024 * 1024 },
        );
        store.limiter(|data| data);
        store.set_epoch_deadline((limits.deadline_ms / EPOCH_TICK_MS).max(1));
        let instance = Instance::new(&mut store, &compiled.module, &[])
            .map_err(|_| "WebAssembly module could not be started.")?;
        let alloc = instance
            .get_typed_func::<u32, u32>(&mut store, "alloc")
            .map_err(|_| "WebAssembly module has no alloc.")?;
        let decrypt = instance
            .get_typed_func::<(u32, u32), u32>(&mut store, "decrypt")
            .map_err(|_| "WebAssembly module has no decrypt.")?;
        let memory = instance
            .get_memory(&mut store, "memory")
            .ok_or("WebAssembly module has no memory.")?;
        let pointer = alloc
            .call(&mut store, input.len() as u32)
            .map_err(|_| "WebAssembly alloc failed.")?;
        if pointer == u32::MAX {
            return Err("WebAssembly alloc refused the input.".into());
        }
        memory
            .write(&mut store, pointer as usize, input)
            .map_err(|_| "WebAssembly write failed.")?;
        let plain_len = decrypt
            .call(&mut store, (pointer, input.len() as u32))
            .map_err(|_| "WebAssembly execution failed or exceeded its deadline.")? as usize;
        if plain_len > input.len().saturating_sub(nonce_bytes) || plain_len > MAX_OUTPUT_BYTES {
            return Err("Invalid decrypted length.".into());
        }
        let mut output = vec![0u8; plain_len];
        memory
            .read(&store, pointer as usize + nonce_bytes, &mut output)
            .map_err(|_| "WebAssembly read failed.")?;
        Ok(output)
    }
}

#[cfg(feature = "engine-wasmi")]
mod native_engine {
    use super::{ExecLimits, MAX_OUTPUT_BYTES};
    use std::sync::Arc;
    use wasmi::{Engine, Linker, Module, Store, StoreLimitsBuilder};

    pub const NAME: &str = "wasmi";

    pub struct Runtime {
        pub engine: Engine,
    }

    pub fn new_runtime(_deadline_ms: u64, _limits: &ExecLimits) -> Result<Runtime, String> {
        let mut config = wasmi::Config::default();
        config.consume_fuel(true);
        Ok(Runtime { engine: Engine::new(&config) })
    }

    pub struct Compiled {
        pub module: Arc<Module>,
    }

    pub fn compile(engine: &Engine, wasm: &[u8]) -> Result<Compiled, String> {
        let module = Module::new(engine, wasm).map_err(|e| format!("Invalid WebAssembly module: {e}"))?;
        if module.imports().len() > 0 {
            return Err("WebAssembly module must not import host functions.".into());
        }
        Ok(Compiled { module: Arc::new(module) })
    }

    pub fn execute(compiled: &Compiled, input: &[u8], nonce_bytes: usize, limits: &ExecLimits) -> Result<Vec<u8>, String> {
        let limiter = StoreLimitsBuilder::new()
            .memory_size((limits.memory_mib * 1024 * 1024) as usize)
            .memories(1)
            .tables(1)
            .build();
        let mut store = Store::new(&compiled.module.engine(), limiter);
        store.limiter(|limits| limits);
        store.set_fuel(limits.fuel).map_err(|_| "Fuel could not be set.")?;
        let linker = Linker::new(&compiled.module.engine());
        let instance = linker
            .instantiate_and_start(&mut store, &compiled.module)
            .map_err(|_| "WebAssembly module could not be started.")?;
        let memory = instance
            .get_memory(&store, "memory")
            .ok_or("WebAssembly module has no memory.")?;
        let alloc = instance
            .get_typed_func::<u32, u32>(&store, "alloc")
            .map_err(|_| "WebAssembly module has no alloc.")?;
        let decrypt = instance
            .get_typed_func::<(u32, u32), u32>(&store, "decrypt")
            .map_err(|_| "WebAssembly module has no decrypt.")?;
        let pointer = alloc
            .call(&mut store, input.len() as u32)
            .map_err(|_| "WebAssembly alloc failed.")?;
        if pointer == u32::MAX {
            return Err("WebAssembly alloc refused the input.".into());
        }
        memory
            .write(&mut store, pointer as usize, input)
            .map_err(|_| "WebAssembly write failed.")?;
        let plain_len = decrypt
            .call(&mut store, (pointer, input.len() as u32))
            .map_err(|_| "WebAssembly execution failed or ran out of fuel.")? as usize;
        if plain_len > input.len().saturating_sub(nonce_bytes) || plain_len > MAX_OUTPUT_BYTES {
            return Err("Invalid decrypted length.".into());
        }
        let mut output = vec![0u8; plain_len];
        memory
            .read(&store, pointer as usize + nonce_bytes, &mut output)
            .map_err(|_| "WebAssembly read failed.")?;
        Ok(output)
    }
}

use native_engine as engine_impl;

struct ExecLimits {
    deadline_ms: u64,
    fuel: u64,
    memory_mib: u64,
}

struct ModuleCache {
    entries: HashMap<u32, Arc<engine_impl::Compiled>>,
    hashes: HashMap<u64, u32>,
    order: VecDeque<u32>,
    capacity: usize,
}

type RunResult = std::result::Result<Vec<u8>, String>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct PendingRun {
    waiters: Vec<oneshot::Sender<RunResult>>,
}

struct State {
    semaphore: Arc<Semaphore>,
    queue_slots: Arc<Semaphore>,
    compile_slots: Arc<Semaphore>,
    runtime: engine_impl::Runtime,
    modules: Mutex<ModuleCache>,
    inflight: Mutex<HashMap<u64, PendingRun>>,
    next_module_id: AtomicU32,
    limits: ExecLimits,
}

static STATE: OnceLock<State> = OnceLock::new();

#[napi(object)]
pub struct DecryptorOptions {
    pub threads: Option<u32>,
    pub queue: Option<u32>,
    pub deadline_ms: Option<u32>,
    pub memory_mib: Option<u32>,
    pub modules: Option<u32>,
    pub fuel: Option<u32>,
}

fn bounded(value: Option<u32>, fallback: usize, min: usize, max: usize) -> usize {
    match value {
        Some(v) => (v as usize).clamp(min, max),
        None => fallback,
    }
}

fn napi_error(message: String) -> Error {
    Error::new(Status::GenericFailure, message)
}

#[napi]
pub fn engine_name() -> String {
    engine_impl::NAME.to_string()
}

#[napi]
pub fn configure(options: Option<DecryptorOptions>) -> Result<()> {
    if STATE.get().is_some() {
        return Ok(());
    }
    let options = options.unwrap_or(DecryptorOptions {
        threads: None,
        queue: None,
        deadline_ms: None,
        memory_mib: None,
        modules: None,
        fuel: None,
    });
    let threads = bounded(options.threads, DEFAULT_THREADS, 1, 16);
    let queue = bounded(options.queue, DEFAULT_QUEUE, 1, 10_000);
    let deadline_ms = bounded(options.deadline_ms, DEFAULT_DEADLINE_MS as usize, 100, 60_000) as u64;
    let memory_mib = bounded(options.memory_mib, DEFAULT_MEMORY_MIB as usize, 1, 64) as u64;
    let modules = bounded(options.modules, DEFAULT_MODULES, 1, 64);
    let fuel = match options.fuel {
        Some(v) if v > 0 => v as u64,
        _ => DEFAULT_FUEL,
    };
    let limits = ExecLimits { deadline_ms, fuel, memory_mib };
    let runtime = engine_impl::new_runtime(deadline_ms, &limits).map_err(napi_error)?;
    let state = State {
        semaphore: Arc::new(Semaphore::new(threads)),
        queue_slots: Arc::new(Semaphore::new(queue)),
        compile_slots: Arc::new(Semaphore::new(2)),
        runtime,
        modules: Mutex::new(ModuleCache {
            entries: HashMap::new(),
            hashes: HashMap::new(),
            order: VecDeque::new(),
            capacity: modules,
        }),
        inflight: Mutex::new(HashMap::new()),
        next_module_id: AtomicU32::new(1),
        limits,
    };
    STATE.set(state).map_err(|_| napi_error("Decryptor is already configured.".into()))?;
    Ok(())
}

fn state() -> std::result::Result<&'static State, Error> {
    STATE.get().ok_or_else(|| napi_error("Decryptor is not configured.".into()))
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

fn hash_input(module_id: u32, input: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    module_id.hash(&mut hasher);
    input.hash(&mut hasher);
    hasher.finish()
}

#[napi]
pub async fn compile_module(wasm: Buffer) -> Result<u32> {
    let state = state()?;
    let bytes = wasm.as_ref().to_vec();
    if bytes.len() > MAX_WASM_BYTES {
        return Err(napi_error("WebAssembly module is too large.".into()));
    }
    let hash = hash_bytes(&bytes);
    let cached = {
        let mut cache = lock(&state.modules);
        let id = cache.hashes.get(&hash).copied();
        if let Some(id) = id {
            if let Some(position) = cache.order.iter().position(|&key| key == id) {
                cache.order.remove(position);
            }
            cache.order.push_back(id);
        }
        id
    };
    if let Some(id) = cached {
        return Ok(id);
    }
    let engine = state.runtime.engine.clone();
    let permit = Arc::clone(&state.compile_slots)
        .acquire_owned()
        .await
        .map_err(|_| napi_error("Compilation task failed.".into()))?;
    let compiled = tokio::task::spawn_blocking(move || engine_impl::compile(&engine, &bytes))
        .await
        .map_err(|_| napi_error("Compilation task failed.".into()))?
        .map_err(napi_error)?;
    drop(permit);
    let inserted = {
        let mut cache = lock(&state.modules);
        let id = cache.hashes.get(&hash).copied().unwrap_or_else(|| {
            let id = state.next_module_id.fetch_add(1, Ordering::Relaxed);
            cache.entries.insert(id, Arc::new(compiled));
            cache.order.push_back(id);
            cache.hashes.insert(hash, id);
            while cache.order.len() > cache.capacity {
                if let Some(evicted) = cache.order.pop_front() {
                    cache.entries.remove(&evicted);
                    cache.hashes.retain(|_, value| *value != evicted);
                }
            }
            id
        });
        if let Some(position) = cache.order.iter().position(|&key| key == id) {
            cache.order.remove(position);
        }
        cache.order.push_back(id);
        id
    };
    Ok(inserted)
}

#[napi]
pub async fn decrypt(module_id: u32, input: Buffer, nonce_bytes: u32) -> Result<Buffer> {
    let state = state()?;
    let nonce_bytes = nonce_bytes as usize;
    let input = Vec::from(&input[..]);
    if nonce_bytes >= input.len() || input.len() > MAX_INPUT_BYTES {
        return Err(napi_error("Invalid decrypt input.".into()));
    }
    let key = hash_input(module_id, &input);

    enum Role {
        Runner,
        Waiter((tokio::sync::OwnedSemaphorePermit, oneshot::Receiver<RunResult>)),
        Rejected,
    }
    let role = {
        let mut inflight = lock(&state.inflight);
        match inflight.entry(key) {
            std::collections::hash_map::Entry::Vacant(vacant) => {
                vacant.insert(PendingRun { waiters: Vec::new() });
                Role::Runner
            }
            std::collections::hash_map::Entry::Occupied(mut occupied) => {
                match Arc::clone(&state.queue_slots).try_acquire_owned() {
                    Ok(slot) => {
                        let (sender, receiver) = oneshot::channel();
                        occupied.get_mut().waiters.push(sender);
                        Role::Waiter((slot, receiver))
                    }
                    Err(_) => Role::Rejected,
                }
            }
        }
    };

    struct InflightGuard {
        state: &'static State,
        key: u64,
    }
    impl Drop for InflightGuard {
        fn drop(&mut self) {
            lock(&self.state.inflight).remove(&self.key);
        }
    }

    let result = match role {
        Role::Rejected => {
            return Err(napi_error("Decrypt queue is full.".into()));
        }
        Role::Waiter((_slot, receiver)) => {
            drop(input);
            receiver
                .await
                .map_err(|_| napi_error("Decryptor run was dropped.".into()))?
        }
        Role::Runner => {
            let _guard = InflightGuard { state, key };
            let result = run_execution(state, module_id, input, nonce_bytes).await;
            let mut pending = lock(&state.inflight).remove(&key);
            if let Some(pending) = pending.as_mut() {
                for sender in pending.waiters.drain(..) {
                    let _ = sender.send(result.clone());
                }
            }
            result
        }
    };

    result.map(Buffer::from).map_err(napi_error)
}

async fn run_execution(state: &'static State, module_id: u32, input: Vec<u8>, nonce_bytes: usize) -> RunResult {
    let slot = Arc::clone(&state.queue_slots)
        .try_acquire_owned()
        .map_err(|_| "Decrypt queue is full.".to_string())?;
    let permit = Arc::clone(&state.semaphore)
        .acquire_owned()
        .await
        .map_err(|_| "Execution task failed.".to_string())?;
    drop(slot);
    let compiled = {
        let cache = lock(&state.modules);
        cache.entries.get(&module_id).cloned()
    };
    let compiled = match compiled {
        Some(compiled) => compiled,
        None => {
            drop(permit);
            return Err("Unknown WebAssembly module.".to_string());
        }
    };
    let limits = ExecLimits {
        deadline_ms: state.limits.deadline_ms,
        fuel: state.limits.fuel,
        memory_mib: state.limits.memory_mib,
    };
    let output = tokio::task::spawn_blocking(move || engine_impl::execute(&compiled, &input, nonce_bytes, &limits))
        .await
        .map_err(|_| "Execution task failed.".to_string())?;
    drop(permit);
    output
}
