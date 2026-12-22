//! The lab worker: plays the games of "Try a change" experiments inside the server.
//!
//! - The play hub's loaded engine answers card-support lookups. Production games run through
//!   `IsolatedSim` in disposable, credential-free child processes. Tests use a fake simulator.
//! - YAMA_LAB_THREADS games at a time (default 1), each with a 32 MiB game stack. Linux children
//!   enforce a 2 GiB data/heap limit plus CPU and output limits; their parent enforces a deadline.
//!   The turn, action, per-turn and game CPU caps remain the experiment's frozen limits.
//! - First in, first out across users, by experiment: every free thread takes the oldest
//!   experiment's next game. A user who isn't an admin has one experiment playing at a time; their
//!   next one waits even when a thread is free, and someone else's runs instead.
//! - Every game's result line is stored as it finishes, with the experiment's progress, in one
//!   short transaction. The summary is rewritten in batches outside it, on a low-priority thread
//!   ([`store`], 2026-11-02), and brought up to date at startup ([`LabWorker::catch_up`]). A game
//!   with no stored result is played (again) by the next pass, so after a restart the worker
//!   resumes queued and running experiments where they stopped, replaying only the games that were
//!   in flight. Storing is conditional (`result IS NULL`), so a game's result is never written
//!   twice, and a result for a deleted experiment is dropped.
//! - Every start is counted (`attempts`). External server stops before a result is stored still
//!   use MAX_ATTEMPTS. A game's abort, memory failure or stack overflow instead ends only its
//!   child and is stored as an unscored error, leaving the server and other games available.
//! - A child that reports a hung step exits with its result. The parent also kills/reaps a child
//!   at its outer deadline, so stuck work cannot retain an in-process thread indefinitely.
//! - A phase game cut short by the machine (the CPU-time cap, a hang, the wall-clock safety net;
//!   [`GameResult::cut_short_by_machine`]) isn't stored the first time: it goes back in the queue,
//!   once, behind the run's other games. A game replays move for move from its schedule line, so
//!   on a healthy machine the retry gives the game's real result; a game that really is that long
//!   ends the same way again and is stored then. Production retries use a fresh child: the
//!   previous process has already exited or been killed.
//! - Cancelling stops an experiment's remaining games from starting; games already running finish
//!   and are kept. Its summary is marked final only once none of its games is playing: by the
//!   cancel itself when none is, otherwise by the worker when the last one is stored
//!   ([`LabWorker::settle`]), and at startup for any a stopped server left open. A game is claimed
//!   (in memory) before the write that starts it, and that write skips experiments no longer
//!   queued or running, so a cancel never sees "nothing playing" while a game of it can still start.
//! - Every game plays on the build the server has now (engine, card data, runner), and its result
//!   line says so. A pod whose one game is stored from another build (the server was redeployed,
//!   or its card data changed, part way through) has that game cleared, so both of its games
//!   replay on this build: a pod is never split across builds. The summary lists every build with
//!   its games.

use super::experiments::{ExperimentSpec, LabCard, LabList, NO_CARD_DATA};
use super::forge::{self, ForgeCards, ForgeClient, ForgeLive, ForgePlay, ForgeView};
use super::pairing::{LIMITS, Limits};
use super::stats::{self, Build, Outcome, Summary};
use crate::error::{AppError, AppResult};
use crate::util::now;
use sqlx::{SqliteConnection, SqlitePool};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use yama_play::lab::{self, DECK_ERRORS, ENGINE, End, GameOptions, GameReport, GameResult, GameSpec, Live, RUNNER, STACK};
use yama_play::{DeckLine, Engine};

/// Seconds without a move before a game counts as hung (the batch runner's default).
const HANG_SECS: u64 = 300;
/// Starts without a stored result before a game is written off instead of played again. Two
/// crashes, then the game is skipped. A game in flight during two ordinary restarts is written off
/// too (rare, and its error says why).
pub const MAX_ATTEMPTS: i64 = 2;
/// How often the worker looks for work when nothing wakes it.
const POLL: Duration = Duration::from_secs(10);
/// How often a waiting game is checked for a hang.
const WATCH_EVERY: Duration = Duration::from_secs(5);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// What plays the games: the rules engine in the server, or a fake in tests.
pub trait Simulator: Send + Sync + 'static {
    /// The engine card data's hash, for labels.
    fn card_data(&self) -> String;
    /// Execution policy is part of the build identity used to keep pairs comparable.
    fn runner(&self) -> String {
        RUNNER.into()
    }

    /// Names in `cards` the engine doesn't know.
    fn unknown(&self, cards: &[LabCard]) -> Vec<String>;
    /// Play one game to its end. The schedule line carries the turn, action and CPU caps; `limits`
    /// (the experiment's, frozen when it was created) adds the per-turn loop guard. Blocking (run it
    /// off the async threads); never panics.
    fn play(&self, spec: &GameSpec, decks: &[Arc<LabList>], limits: &Limits) -> GameResult;
    /// Game threads written off as hung that are still running. Each keeps a core busy, so the
    /// worker starts that many fewer games at a time.
    fn stuck(&self) -> usize {
        0
    }
    /// What became of an earlier try of `game` that was written off as hung (in this process).
    fn earlier_try(&self, _game: &str) -> EarlierTry {
        EarlierTry::Unknown
    }
}

/// An earlier try of a game written off as hung.
pub enum EarlierTry {
    /// Never written off as hung in this process (or its result was taken already).
    Unknown,
    /// Its thread is still busy.
    Playing,
    /// Its thread finished after all, with this result.
    Finished(GameResult),
}

/// The build a simulator plays on: the engine and runner this server was built with, and the
/// simulator's card data (what every result line it writes carries).
pub fn current_build(sim: &dyn Simulator) -> Build {
    Build { engine: ENGINE.into(), card_data: sim.card_data(), runner: sim.runner() }
}

fn deck_lines(cards: &[LabCard]) -> Vec<DeckLine<'_>> {
    cards
        .iter()
        .map(|c| DeckLine { oracle_id: c.oracle_id.as_deref().unwrap_or(""), name: &c.name, qty: c.qty, commander: c.commander })
        .collect()
}

/// The real simulator: the play hub's engine and the lab core.
pub struct EngineSim {
    engine: Arc<Engine>,
    card_data: String,
    hang: Duration,
    /// Games written off as hung whose threads are still running.
    stuck: Arc<AtomicUsize>,
    /// Games written off as hung, by game id: None while the thread is busy, then its result.
    late: Arc<Mutex<HashMap<String, Option<GameResult>>>>,
}

impl EngineSim {
    pub fn new(engine: Arc<Engine>, card_data: String) -> Self {
        Self { engine, card_data, hang: Duration::from_secs(HANG_SECS), stuck: Arc::default(), late: Arc::default() }
    }
}

/// A game thread's state, shared with the thread watching it.
const RUNNING: u8 = 0;
const FINISHED: u8 = 1;
const WRITTEN_OFF: u8 = 2;

/// Marks a game thread finished when it ends (even by a panic), and frees its place in the stuck
/// count if the watcher had already written it off.
struct ThreadExit {
    state: Arc<AtomicU8>,
    stuck: Arc<AtomicUsize>,
    game: String,
}

impl Drop for ThreadExit {
    fn drop(&mut self) {
        if self.state.swap(FINISHED, Ordering::SeqCst) == WRITTEN_OFF {
            let left = self.stuck.fetch_sub(1, Ordering::SeqCst) - 1;
            tracing::warn!(game = %self.game, stuck_threads = left, "a lab game written off as hung has ended after all; its thread is free again");
        }
    }
}

/// The watcher's side: write a running game off and count its thread as stuck. False when the game
/// finished first (its report is then waiting in the channel). Counted before the state changes,
/// so the thread can never uncount itself first.
fn write_off(state: &AtomicU8, stuck: &AtomicUsize) -> bool {
    stuck.fetch_add(1, Ordering::SeqCst);
    if state.compare_exchange(RUNNING, WRITTEN_OFF, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
        true
    } else {
        stuck.fetch_sub(1, Ordering::SeqCst);
        false
    }
}

impl Simulator for EngineSim {
    fn card_data(&self) -> String {
        self.card_data.clone()
    }

    fn unknown(&self, cards: &[LabCard]) -> Vec<String> {
        // Name lookups only: quantities are never expanded here.
        self.engine.unknown_cards(&deck_lines(cards))
    }

    fn stuck(&self) -> usize {
        self.stuck.load(Ordering::SeqCst)
    }

    fn earlier_try(&self, game: &str) -> EarlierTry {
        let mut late = lock(&self.late);
        match late.get(game) {
            None => EarlierTry::Unknown,
            Some(None) => EarlierTry::Playing,
            Some(Some(_)) => late.remove(game).flatten().map_or(EarlierTry::Unknown, EarlierTry::Finished),
        }
    }

    fn play(&self, spec: &GameSpec, decks: &[Arc<LabList>], limits: &Limits) -> GameResult {
        let failed = |end: End, why: String| GameReport::failed(spec, &self.card_data, end, why).result;
        let difficulty = match spec.check() {
            Ok(d) => d,
            Err(e) => return failed(End::Error, e),
        };
        if decks.len() != spec.decks.len() {
            return failed(End::Error, format!("{DECK_ERRORS} {} decks for {} seats", decks.len(), spec.decks.len()));
        }
        let mut seats = Vec::with_capacity(decks.len());
        // What each seat's AI is told about its list: the combos frozen with it (`LabList::combos`).
        let mut combos = Vec::with_capacity(decks.len());
        let mut problems = Vec::new();
        for (id, list) in spec.decks.iter().zip(decks) {
            let lines = deck_lines(&list.cards);
            let (deck, report) = self.engine.resolve_deck(&lines);
            if !report.missing.is_empty() {
                problems.push(format!("{id}: unknown cards: {}", report.missing.join("; ")));
            }
            // With what rehearsing each one before the run showed, when that was frozen too; the
            // command-line runners build a seat's combos the same way (`lab::load_deck`).
            combos.push(lab::seat_combos(&self.engine, &lines, &list.combos));
            seats.push(deck);
        }
        if !problems.is_empty() {
            return failed(End::Error, format!("{DECK_ERRORS} {}", problems.join(" | ")));
        }
        // With loop detection, as lab games play since 13 Nov 2026 (`GameOptions::default`).
        let opts = GameOptions { turn_action_cap: limits.turn_action_cap, combos, ..GameOptions::default() };
        let live = Arc::new(Mutex::new(Live::new()));
        let state = Arc::new(AtomicU8::new(RUNNING));
        let (tx, rx) = std::sync::mpsc::channel();
        let started = {
            let exit = ThreadExit { state: Arc::clone(&state), stuck: Arc::clone(&self.stuck), game: spec.game.clone() };
            let (engine, spec, card_data, live) = (Arc::clone(&self.engine), spec.clone(), self.card_data.clone(), Arc::clone(&live));
            let (state, late) = (Arc::clone(&state), Arc::clone(&self.late));
            std::thread::Builder::new().name(format!("game {}", spec.game)).stack_size(STACK).spawn(move || {
                let _exit = exit;
                let report = lab::play_game(&engine, &spec, difficulty, seats, &card_data, &opts, &live);
                // Marked finished before it is sent: a watcher that then fails to write it off waits
                // for the report. A game already written off keeps its result for its retry, and
                // `_exit` frees its place among the stuck threads.
                if state.compare_exchange(RUNNING, FINISHED, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
                    let _ = tx.send(report);
                } else {
                    lock(&late).insert(spec.game.clone(), Some(report.result));
                }
            })
        };
        if let Err(e) = started {
            return failed(End::Error, format!("could not start the game's thread: {e}"));
        }
        loop {
            match rx.recv_timeout(WATCH_EVERY) {
                Ok(report) => {
                    for note in &report.notes {
                        tracing::info!(game = %spec.game, "lab: {note}");
                    }
                    return report.result;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    let l = lock(&live);
                    if l.last_step.elapsed() < self.hang {
                        continue;
                    }
                    if !write_off(&state, &self.stuck) {
                        // It finished just now: take its result.
                        continue;
                    }
                    // Unless the thread has already left its result here (it finished in between).
                    lock(&self.late).entry(spec.game.clone()).or_insert(None);
                    tracing::error!(
                        game = %spec.game,
                        at = %l.at,
                        stuck_threads = self.stuck.load(Ordering::SeqCst),
                        "lab game hung (no move for {}s); written off as an error. Its thread keeps a core busy, and the lab plays one game \
                         fewer at a time, until it ends or the server restarts",
                        self.hang.as_secs()
                    );
                    return lab::hung_result(spec, &self.card_data, &l, self.hang.as_secs());
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return failed(End::Panic, "the game's thread ended without a result".into());
                }
            }
        }
    }
}

/// Whether the worker can simulate.
pub enum SimState {
    /// The engine is still loading.
    Starting,
    Ready(Arc<dyn Simulator>),
    /// No engine card data (or it failed to load): experiments are unavailable.
    Missing(String),
}

/// An experiment's lists by deck id (its base, its changed list and its opponents) and its limits,
/// read once from its spec.
pub(crate) struct Frozen {
    lists: HashMap<String, Arc<LabList>>,
    limits: Limits,
    /// The Forge AI profile its Forge games play.
    profile: String,
}

#[derive(Default)]
struct Inner {
    /// (experiment, game) pairs claimed to play now: from just before the write that starts them
    /// until their result is stored (or the start is called off).
    in_flight: HashSet<(String, String)>,
    /// Each playing experiment's lists and limits.
    frozen: HashMap<String, Arc<Frozen>>,
    /// Experiments already checked for pods half played on another build (in this process).
    build_checked: HashSet<String>,
    /// Game tasks not finished yet (result stored and the experiment settled).
    tasks: usize,
    /// Of `in_flight`, the games handed to the Forge worker (they don't use a lab thread).
    forge_busy: usize,
}

/// One game handed to a thread.
pub(crate) struct Job {
    pub experiment: String,
    pub game: String,
    pub spec: GameSpec,
    pub limits: Limits,
    /// The seats' lists, or why the game can't be played (stored as its error, unplayed).
    pub decks: Result<Vec<Arc<LabList>>, String>,
    /// The Forge AI profile (Forge games only; phase games use the schedule line's difficulty).
    pub profile: String,
    /// Put back in the queue once already, after the machine cut its first try short.
    pub retried: bool,
}

pub struct LabWorker {
    pool: SqlitePool,
    threads: usize,
    sim: RwLock<SimState>,
    wake: Notify,
    inner: Mutex<Inner>,
    /// The Forge worker, when YAMA_FORGE_URL and YAMA_FORGE_SECRET are set (`forge.rs`).
    forge: Option<Arc<dyn ForgeClient>>,
    forge_live: Mutex<ForgeLive>,
    forge_wake: Notify,
    /// What an owner's worker downloads (`remote::runtime_info`): hashing the binary and the card
    /// export takes over a second, and neither changes while the server runs.
    pub(super) runtime: tokio::sync::OnceCell<serde_json::Value>,
}

impl LabWorker {
    #[cfg(test)]
    pub fn new(pool: SqlitePool, threads: usize, state: SimState) -> Arc<Self> {
        Self::new_with_forge(pool, threads, state, None)
    }

    pub fn new_with_forge(pool: SqlitePool, threads: usize, state: SimState, forge: Option<Arc<dyn ForgeClient>>) -> Arc<Self> {
        Arc::new(Self {
            pool,
            threads,
            sim: RwLock::new(state),
            wake: Notify::new(),
            inner: Mutex::new(Inner::default()),
            forge,
            forge_live: Mutex::default(),
            forge_wake: Notify::new(),
            runtime: tokio::sync::OnceCell::new(),
        })
    }

    /// The server's worker: waits for the play hub's engine, then plays experiments until the
    /// server stops. With `threads` 0 the lab is off: experiments can be read but not started.
    pub fn start(
        pool: SqlitePool,
        threads: usize,
        hub: Arc<crate::play::PlayHub>,
        card_data: Option<std::path::PathBuf>,
        forge: Option<Arc<dyn ForgeClient>>,
    ) -> Arc<Self> {
        let Some(path) = card_data.filter(|p| p.exists()) else {
            let worker = Self::new_with_forge(pool, threads, SimState::Missing(NO_CARD_DATA.into()), None);
            worker.spawn_settle_left_over();
            return worker;
        };
        let worker = Self::new_with_forge(pool, threads, SimState::Starting, forge);
        worker.spawn_settle_left_over();
        if worker.forge.is_some() {
            let w = Arc::clone(&worker);
            tokio::spawn(async move { w.run_forge().await });
        }
        let w = Arc::clone(&worker);
        let hash = lab::card_data_hash(&path);
        tokio::spawn(async move {
            loop {
                match hub.engine_for_lab() {
                    Ok(engine) => {
                        *w.sim.write().unwrap_or_else(|e| e.into_inner()) = SimState::Ready(Arc::new(super::process::IsolatedSim::new(engine, hash, path)));
                        break;
                    }
                    Err(None) => tokio::time::sleep(Duration::from_secs(2)).await,
                    Err(Some(why)) => {
                        *w.sim.write().unwrap_or_else(|e| e.into_inner()) = SimState::Missing(format!("{NO_CARD_DATA} ({why})"));
                        return;
                    }
                }
            }
            if w.threads == 0 {
                tracing::info!("simulation lab off (YAMA_LAB_THREADS=0): experiments wait until it's turned on");
                return;
            }
            // Lab games' panics are reported with the game's id; others go to the previous hook.
            lab::install_panic_hook();
            tracing::info!(threads = w.threads, "simulation lab worker ready");
            w.run().await;
        });
        worker
    }

    /// Games the lab plays at once (YAMA_LAB_THREADS; 0 = the lab is off).
    pub fn threads(&self) -> usize {
        self.threads
    }

    /// For reading experiments: refused only when this server has no engine card data.
    pub fn check_available(&self) -> AppResult<()> {
        match &*self.sim.read().unwrap_or_else(|e| e.into_inner()) {
            SimState::Missing(why) => Err(AppError::Unavailable(why.clone())),
            _ => Ok(()),
        }
    }

    /// For starting an experiment: the simulator, once the engine is loaded and the lab is on.
    pub fn simulator(&self) -> AppResult<Arc<dyn Simulator>> {
        match &*self.sim.read().unwrap_or_else(|e| e.into_inner()) {
            SimState::Missing(why) => Err(AppError::Unavailable(why.clone())),
            SimState::Starting => Err(AppError::Unavailable("The rules engine is still starting; try again in a minute".into())),
            SimState::Ready(_) if self.threads == 0 => Err(AppError::Unavailable("Simulations are turned off on this server (YAMA_LAB_THREADS is 0)".into())),
            SimState::Ready(sim) => Ok(Arc::clone(sim)),
        }
    }

    /// Runtime metadata/lookups remain available when built-in execution is paused.
    pub(super) fn ready(&self) -> Option<Arc<dyn Simulator>> {
        match &*self.sim.read().unwrap_or_else(|e| e.into_inner()) {
            SimState::Ready(sim) => Some(Arc::clone(sim)),
            _ => None,
        }
    }

    /// Look for work now (after an experiment is created or cancelled).
    pub fn wake(&self) {
        self.wake.notify_one();
    }

    /// Whether a game of `experiment` is claimed or playing now.
    pub fn playing(&self, experiment: &str) -> bool {
        lock(&self.inner).in_flight.iter().any(|(e, _)| e == experiment)
    }

    /// After an experiment's last game in flight is stored or called off: a cancelled experiment
    /// whose games are all in gets its final summary. Other experiments are left alone. The
    /// immediate transaction waits for a cancel being written, so it sees that cancel.
    pub(crate) async fn settle(&self, experiment: &str) -> AppResult<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let status: Option<String> = sqlx::query_scalar("SELECT status FROM lab_experiments WHERE id = ?").bind(experiment).fetch_optional(&mut *tx).await?;
        if status.as_deref() == Some("cancelled") && !self.playing(experiment) {
            refresh(&mut tx, experiment, true).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Settle every cancelled experiment whose summary is still open. At startup a stopped server
    /// may have left some, cancelled while a game was in flight. Returns how many it looked at.
    pub async fn settle_left_over(&self) -> AppResult<usize> {
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM lab_experiments WHERE status = 'cancelled' AND (summary IS NULL OR json_extract(summary, '$.verdict.final') IS NOT 1)",
        )
        .fetch_all(&self.pool)
        .await?;
        for id in &ids {
            self.settle(id).await?;
        }
        Ok(ids.len())
    }

    /// Rewrite the summaries of finished experiments summarized before `settle_pods` (2026-10-23),
    /// so an unclear run says how many pods would settle it. The games aren't touched. Returns how
    /// many it rewrote.
    pub async fn resummarize_old(&self) -> AppResult<usize> {
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM lab_experiments WHERE status IN ('done','failed') AND summary IS NOT NULL
               AND json_valid(summary) AND json_type(summary, '$.paired.settle_pods') IS NULL",
        )
        .fetch_all(&self.pool)
        .await?;
        for id in &ids {
            let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
            refresh(&mut tx, id, true).await?;
            tx.commit().await?;
        }
        Ok(ids.len())
    }

    /// Bring every queued or running experiment's summary up to date. Summaries are rewritten in
    /// batches ([`store`]), so a stopped server can leave one behind its results, or a run whose
    /// last game was stored still running; this finishes it. Returns how many it looked at.
    pub async fn catch_up(&self) -> AppResult<usize> {
        let ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM lab_experiments WHERE status IN ('queued','running') AND games_done > 0").fetch_all(&self.pool).await?;
        for id in &ids {
            summarize(&self.pool, id).await?;
        }
        Ok(ids.len())
    }

    fn spawn_settle_left_over(self: &Arc<Self>) {
        let w = Arc::clone(self);
        tokio::spawn(async move {
            if let Err(e) = w.settle_left_over().await {
                tracing::error!(error = %e, "lab: settling cancelled experiments failed");
            }
            if let Err(e) = w.catch_up().await {
                tracing::error!(error = %e, "lab: bringing summaries up to date failed");
            }
            match w.resummarize_old().await {
                Ok(0) => {}
                Ok(n) => tracing::info!(experiments = n, "lab: summaries of finished experiments rewritten"),
                Err(e) => tracing::error!(error = %e, "lab: rewriting old summaries failed"),
            }
        });
    }

    /// Drop claims on games that won't play, then settle their experiments if nothing else of
    /// theirs is playing.
    async fn release(&self, jobs: &[Job]) {
        let mut idle = Vec::new();
        {
            let mut inner = lock(&self.inner);
            for j in jobs {
                inner.in_flight.remove(&(j.experiment.clone(), j.game.clone()));
            }
            for j in jobs {
                if !idle.contains(&j.experiment) && !inner.in_flight.iter().any(|(e, _)| *e == j.experiment) {
                    idle.push(j.experiment.clone());
                }
            }
        }
        for experiment in idle {
            if let Err(e) = self.settle(&experiment).await {
                tracing::error!(experiment = %experiment, error = %e, "lab: settling an experiment failed");
            }
        }
    }

    /// Finish runs whose every game is stored but which still say queued or running: their last
    /// summary failed, and summaries are written outside the results' transactions, so no later
    /// result would. Recounts inside an immediate transaction, as a cancel does.
    pub(crate) async fn finish_complete(&self) -> AppResult<usize> {
        let ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM lab_experiments WHERE status IN ('queued','running') AND games_total > 0 AND games_done >= games_total")
                .fetch_all(&self.pool)
                .await?;
        for id in &ids {
            let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
            refresh(&mut tx, id, false).await?;
            tx.commit().await?;
        }
        Ok(ids.len())
    }

    pub async fn run(self: Arc<Self>) {
        // Workers can't have reported while the server was down, so the first check waits as long
        // as it would let a worker be quiet.
        let mut next_return_check = Instant::now() + Duration::from_secs(super::remote::RETURN_AFTER_SECONDS as u64);
        loop {
            // Once a minute: routed runs whose workers went quiet come back to this worker.
            if Instant::now() >= next_return_check {
                next_return_check = Instant::now() + Duration::from_secs(60);
                match super::remote::return_stalled(&self.pool).await {
                    Ok(back) if !back.is_empty() => self.wake.notify_one(),
                    Ok(_) => {}
                    Err(e) => tracing::error!(error = %e, "lab: checking routed runs for quiet workers failed; trying again shortly"),
                }
            }
            if let Err(e) = self.finish_complete().await {
                tracing::error!(error = %e, "lab: finishing runs whose games are all in failed; trying again shortly");
            }
            if let Err(e) = self.tick().await {
                tracing::error!(error = %e, "lab worker pass failed; trying again shortly");
            }
            tokio::select! {
                _ = self.wake.notified() => {}
                _ = tokio::time::sleep(POLL) => {}
            }
        }
    }

    /// Hand Forge games to the Forge worker until the server stops (`forge.rs`).
    pub async fn run_forge(self: Arc<Self>) {
        loop {
            if let Err(e) = self.finish_complete().await {
                tracing::error!(error = %e, "lab: finishing runs whose games are all in failed; trying again shortly");
            }
            if let Err(e) = self.forge_tick().await {
                tracing::error!(error = %e, "lab: Forge pass failed; trying again shortly");
            }
            tokio::select! {
                _ = self.forge_wake.notified() => {}
                _ = tokio::time::sleep(forge::POLL) => {}
            }
        }
    }

    /// Ask the Forge worker how it is, then hand it games for its free slots. Returns how many
    /// it was handed (written-off games included). Nothing is claimed while it doesn't answer, so
    /// its games wait.
    pub(crate) async fn forge_tick(self: &Arc<Self>) -> AppResult<usize> {
        let Some(client) = self.forge.clone() else { return Ok(0) };
        let status = match client.status().await {
            Ok(s) => s,
            Err(e) => {
                let mut live = lock(&self.forge_live);
                if live.error.as_deref() != Some(e.as_str()) {
                    tracing::warn!(error = %e, "lab: the Forge worker didn't answer; its games wait");
                }
                live.error = Some(e);
                return Ok(0);
            }
        };
        {
            let mut live = lock(&self.forge_live);
            if live.cards.as_ref().is_none_or(|c| c.engine() != status.engine) {
                live.cards = Some(Arc::new(ForgeCards::new(&status.engine)));
            }
            if !live.online() {
                tracing::info!(engine = %status.engine, slots = status.slots, "lab: the Forge worker is online");
            }
            live.status = Some(status.clone());
            live.last_ok = Some(std::time::Instant::now());
            live.last_seen = Some(now());
            live.error = None;
        }
        let busy = lock(&self.inner).forge_busy;
        let free = status.slots.saturating_sub(busy);
        if free == 0 {
            return Ok(0);
        }
        let jobs = self.next_jobs_for("forge", free).await?;
        if jobs.is_empty() {
            return Ok(0);
        }
        {
            let mut inner = lock(&self.inner);
            for job in &jobs {
                inner.in_flight.insert((job.experiment.clone(), job.game.clone()));
            }
            inner.forge_busy += jobs.len();
        }
        let active = match self.mark_started_for(&jobs, true).await {
            Ok(active) => active,
            Err(e) => {
                self.release_forge(&jobs).await;
                return Err(e);
            }
        };
        let (go, stopped): (Vec<Job>, Vec<Job>) = jobs.into_iter().partition(|j| active.contains(&j.experiment));
        if !stopped.is_empty() {
            self.release_forge(&stopped).await;
        }
        let started = go.len();
        lock(&self.inner).tasks += started;
        for job in go {
            let me = Arc::clone(self);
            let (client, status) = (Arc::clone(&client), status.clone());
            tokio::spawn(async move { me.play_forge_one(client, status, job).await });
        }
        Ok(started)
    }

    async fn release_forge(&self, jobs: &[Job]) {
        {
            let mut inner = lock(&self.inner);
            inner.forge_busy = inner.forge_busy.saturating_sub(jobs.len());
        }
        self.release(jobs).await;
    }

    async fn play_forge_one(self: Arc<Self>, client: Arc<dyn ForgeClient>, status: forge::ForgeStatus, job: Job) {
        let result = match &job.decks {
            Err(why) => Some(forge::failed_result(&job.spec, Some(&status), &job.profile, why.clone())),
            Ok(decks) => match client.play(ForgePlay::new(&job.experiment, &job.spec, &job.profile, decks)).await {
                Ok(r) => Some(forge::checked_result(&job.spec, Some(&status), &job.profile, r)),
                Err(e) => {
                    // It stays unplayed and goes back in the queue; its attempts are counted, so
                    // one that never comes back is written off after FORGE_MAX_ATTEMPTS.
                    tracing::warn!(experiment = %job.experiment, game = %job.game, error = %e, "lab: a Forge game didn't come back; it goes back in the queue");
                    None
                }
            },
        };
        if let Some(result) = result
            && let Err(e) = store(&self.pool, &job.experiment, &job.game, &result).await
        {
            tracing::error!(experiment = %job.experiment, game = %job.game, error = %e, "storing a Forge lab result failed");
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        let last = {
            let mut inner = lock(&self.inner);
            inner.in_flight.remove(&(job.experiment.clone(), job.game.clone()));
            inner.forge_busy = inner.forge_busy.saturating_sub(1);
            !inner.in_flight.iter().any(|(e, _)| *e == job.experiment)
        };
        if last && let Err(e) = self.settle(&job.experiment).await {
            tracing::error!(experiment = %job.experiment, error = %e, "lab: settling an experiment failed");
        }
        lock(&self.inner).tasks -= 1;
        self.forge_wake.notify_one();
    }

    /// The Forge worker as the Lab and admin pages show it.
    pub fn forge_view(&self) -> ForgeView {
        let playing = lock(&self.inner).forge_busy;
        lock(&self.forge_live).view(self.forge.is_some(), playing)
    }

    /// The Forge worker, when this server has one.
    pub fn forge_client(&self) -> Option<Arc<dyn ForgeClient>> {
        self.forge.clone()
    }

    /// What the online Forge worker has said about card names so far (none while it is offline).
    pub fn forge_cards(&self) -> Option<Arc<ForgeCards>> {
        let live = lock(&self.forge_live);
        if live.online() { live.cards.clone() } else { None }
    }

    /// The online Forge worker's engine label ("forge 2.0.16-745401a4+yama3.54567890").
    pub fn forge_engine(&self) -> Option<String> {
        let live = lock(&self.forge_live);
        if live.online() { live.status.as_ref().map(|s| s.engine.clone()) } else { None }
    }

    /// What creating a run needs to know about Forge.
    pub fn forge_access(&self) -> forge::ForgeAccess {
        forge::ForgeAccess { client: self.forge_client(), cards: self.forge_cards(), engine: self.forge_engine() }
    }

    /// Wake the Forge dispatcher (after an experiment with Forge games is created).
    pub fn wake_forge(&self) {
        self.forge_wake.notify_one();
    }

    /// Start games on free threads. Returns how many started (written-off games included).
    pub(crate) async fn tick(self: &Arc<Self>) -> AppResult<usize> {
        let Some(sim) = self.ready() else { return Ok(0) };
        let busy = {
            let inner = lock(&self.inner);
            inner.in_flight.len().saturating_sub(inner.forge_busy) + sim.stuck()
        };
        let free = self.threads.saturating_sub(busy);
        if free == 0 {
            return Ok(0);
        }
        self.replay_split_pods(&current_build(sim.as_ref())).await?;
        let jobs = self.next_jobs(free).await?;
        if jobs.is_empty() {
            return Ok(0);
        }
        // Claim the games before the write that starts them: a cancel written after that write
        // sees them as playing, and leaves its summary open until they're in.
        {
            let mut inner = lock(&self.inner);
            for job in &jobs {
                inner.in_flight.insert((job.experiment.clone(), job.game.clone()));
            }
        }
        let active = match self.mark_started(&jobs).await {
            Ok(active) => active,
            Err(e) => {
                // Nothing was written: the next pass tries again.
                self.release(&jobs).await;
                return Err(e);
            }
        };
        // Experiments cancelled, finished or deleted since the games were picked start nothing.
        let (go, stopped): (Vec<Job>, Vec<Job>) = jobs.into_iter().partition(|j| active.contains(&j.experiment));
        if !stopped.is_empty() {
            self.release(&stopped).await;
        }
        let started = go.len();
        lock(&self.inner).tasks += started;
        for job in go {
            let me = Arc::clone(self);
            let sim = Arc::clone(&sim);
            tokio::spawn(async move { me.play_one(sim, job).await });
        }
        Ok(started)
    }

    /// Mark the jobs' experiments running and count each game's start, in one transaction, before
    /// any game starts. Returns the experiments still queued or running; jobs of any other are
    /// not counted and must not start.
    pub(crate) async fn mark_started(&self, jobs: &[Job]) -> AppResult<HashSet<String>> {
        self.mark_started_for(jobs, false).await
    }

    async fn mark_started_for(&self, jobs: &[Job], forge: bool) -> AppResult<HashSet<String>> {
        let stamp = now();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let mut active = HashSet::new();
        for experiment in jobs.iter().map(|j| j.experiment.as_str()).collect::<HashSet<_>>() {
            let n = sqlx::query(
                "UPDATE lab_experiments SET status = 'running', started_at = IFNULL(started_at, ?),
                    updated_at = CASE WHEN status = 'queued' THEN ? ELSE updated_at END
                 WHERE id = ? AND status IN ('queued','running')
                 AND (? OR NOT EXISTS (SELECT 1 FROM lab_execution_runs r WHERE r.experiment_id = lab_experiments.id AND r.comparison = 0 AND r.cancelled_at IS NULL))",
            )
            .bind(&stamp)
            .bind(&stamp)
            .bind(experiment)
            .bind(forge)
            .execute(&mut *tx)
            .await?
            .rows_affected();
            if n > 0 {
                active.insert(experiment.to_string());
            }
        }
        for job in jobs.iter().filter(|j| j.decks.is_ok() && active.contains(&j.experiment)) {
            sqlx::query("UPDATE lab_experiment_games SET attempts = attempts + 1 WHERE experiment_id = ? AND game = ? AND result IS NULL")
                .bind(&job.experiment)
                .bind(&job.game)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(active)
    }

    /// Pods half played on another build: the stored game is cleared, so both games of the pod
    /// replay on `build` and no pod is split across builds. A pod already split (stored by a
    /// server without this check) has its games from other builds cleared too. Each queued or
    /// running experiment is checked once per process: everything this process stores is on its
    /// own build.
    async fn replay_split_pods(&self, build: &Build) -> AppResult<()> {
        let active: HashSet<String> =
            sqlx::query_scalar("SELECT id FROM lab_experiments WHERE status IN ('queued','running') AND NOT EXISTS (SELECT 1 FROM lab_execution_runs r WHERE r.experiment_id=lab_experiments.id AND r.comparison=0 AND r.cancelled_at IS NULL)").fetch_all(&self.pool).await?.into_iter().collect();
        let todo: Vec<String> = {
            let mut inner = lock(&self.inner);
            inner.build_checked.retain(|id| active.contains(id));
            active.iter().filter(|id| !inner.build_checked.contains(*id)).cloned().collect()
        };
        for id in todo {
            let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
            let cleared = sqlx::query(SPLIT_PODS)
                .bind(&id)
                .bind(MAX_ATTEMPTS)
                .bind(&id)
                .bind(&build.engine)
                .bind(&build.card_data)
                .bind(&build.runner)
                .execute(&mut *tx)
                .await?
                .rows_affected();
            if cleared > 0 {
                refresh(&mut tx, &id, false).await?;
            }
            tx.commit().await?;
            if cleared > 0 {
                tracing::warn!(
                    experiment = %id,
                    games = cleared,
                    engine = %build.engine,
                    card_data = %build.card_data,
                    runner = %build.runner,
                    "lab: games stored from another build cleared, so their pods replay on this one"
                );
            }
            lock(&self.inner).build_checked.insert(id);
        }
        Ok(())
    }

    async fn play_one(self: Arc<Self>, sim: Arc<dyn Simulator>, job: Job) {
        let earlier = if job.retried { sim.earlier_try(&job.game) } else { EarlierTry::Unknown };
        let failed = |end, why| {
            let mut result = GameReport::failed(&job.spec, &sim.card_data(), end, why).result;
            result.runner = sim.runner();
            result
        };
        let result = match (earlier, job.decks) {
            (EarlierTry::Finished(r), _) => {
                tracing::info!(experiment = %job.experiment, game = %job.game, end = r.end.as_str(), "lab: a game written off as hung finished after all; its result is kept");
                r
            }
            (EarlierTry::Playing, _) => failed(End::Error, STILL_HUNG.into()),
            (EarlierTry::Unknown, Err(why)) => failed(End::Error, why),
            (EarlierTry::Unknown, Ok(decks)) => {
                let (spec, limits) = (job.spec.clone(), job.limits);
                let s = Arc::clone(&sim);
                tokio::task::spawn_blocking(move || s.play(&spec, &decks, &limits))
                    .await
                    .unwrap_or_else(|e| failed(End::Panic, format!("the game's runner stopped: {e}")))
            }
        };
        let deferred = !job.retried
            && result.cut_short_by_machine()
            && defer(&self.pool, &job.experiment, &job.game).await.unwrap_or_else(|e| {
                tracing::error!(experiment = %job.experiment, game = %job.game, error = %e, "lab: putting a game back in the queue failed; its result is stored");
                false
            });
        if deferred {
            tracing::info!(
                experiment = %job.experiment,
                game = %job.game,
                end = result.end.as_str(),
                turn = result.turns,
                actions = result.actions,
                "lab: the machine cut this game short; it plays once more after the run's other games"
            );
        } else if let Err(e) = store(&self.pool, &job.experiment, &job.game, &result).await {
            // The game stays unplayed in the database and is played again on a later pass.
            tracing::error!(experiment = %job.experiment, game = %job.game, error = %e, "storing a lab result failed");
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        let last = {
            let mut inner = lock(&self.inner);
            inner.in_flight.remove(&(job.experiment.clone(), job.game.clone()));
            !inner.in_flight.iter().any(|(e, _)| *e == job.experiment)
        };
        if last && let Err(e) = self.settle(&job.experiment).await {
            tracing::error!(experiment = %job.experiment, error = %e, "lab: settling an experiment failed");
        }
        lock(&self.inner).tasks -= 1;
        self.wake.notify_one();
    }

    /// The next phase games to play (see [`Self::next_jobs_for`]).
    pub(crate) async fn next_jobs(&self, free: usize) -> AppResult<Vec<Job>> {
        self.next_jobs_for("phase", free).await
    }

    /// The next games of `engine` ("phase" or "forge") to play, oldest experiment first, at most
    /// `free`, skipping games in flight. A disabled account's experiments wait until it is enabled
    /// again.
    pub(crate) async fn next_jobs_for(&self, engine: &str, free: usize) -> AppResult<Vec<Job>> {
        let max_attempts = if engine == "forge" { forge::FORGE_MAX_ATTEMPTS } else { MAX_ATTEMPTS };
        let experiments: Vec<(String, String, bool)> = sqlx::query_as(
            "SELECT e.id, e.owner_id, u.is_admin FROM lab_experiments e JOIN users u ON u.id = e.owner_id
             WHERE e.status IN ('queued','running') AND u.disabled_at IS NULL ORDER BY e.created_at, e.rowid",
        )
        .fetch_all(&self.pool)
        .await?;
        let in_flight = lock(&self.inner).in_flight.clone();
        let mut owners = HashSet::new();
        let mut eligible = HashSet::new();
        let mut jobs = Vec::new();
        for (id, owner, admin) in experiments {
            // One experiment at a time for anyone but an admin: their oldest unfinished one.
            if !admin && !owners.insert(owner) {
                continue;
            }
            eligible.insert(id.clone());
            if jobs.len() >= free {
                continue;
            }
            let busy = in_flight.iter().filter(|(e, _)| *e == id).count();
            // Games put back after the machine cut them short come after the rest.
            let rows: Vec<(String, String, i64, bool)> = sqlx::query_as(
                "SELECT game, spec, attempts, retried FROM lab_experiment_games WHERE experiment_id = ? AND engine = ? AND result IS NULL
                 AND (engine != 'phase' OR NOT EXISTS (SELECT 1 FROM lab_execution_runs r WHERE r.experiment_id=lab_experiment_games.experiment_id AND r.comparison=0 AND r.cancelled_at IS NULL)) ORDER BY retried, ord LIMIT ?",
            )
            .bind(&id)
            .bind(engine)
            .bind((free - jobs.len() + busy) as i64)
            .fetch_all(&self.pool)
            .await?;
            let mut frozen: Option<Result<Arc<Frozen>, String>> = None;
            for (game, spec, attempts, retried) in rows {
                if jobs.len() >= free {
                    break;
                }
                if in_flight.contains(&(id.clone(), game.clone())) {
                    continue;
                }
                if frozen.is_none() {
                    frozen = Some(self.frozen_for(&id).await?);
                }
                let frozen = frozen.as_ref().expect("just loaded");
                let spec = match serde_json::from_str::<GameSpec>(&spec) {
                    Ok(spec) => spec,
                    Err(e) => {
                        // Store it as failed rather than retrying a line that can't be read.
                        let g = GameSpec { game: game.clone(), seed: 0, decks: vec![], difficulty: String::new(), max_turns: 0, max_actions: 0, max_seconds: 0, pilots: None };
                        let profile = frozen.as_ref().map_or_else(|_| forge::DEFAULT_PROFILE.to_string(), |f| f.profile.clone());
                        jobs.push(Job { experiment: id.clone(), game, spec: g, limits: LIMITS, decks: Err(format!("unreadable schedule line: {e}")), profile, retried });
                        continue;
                    }
                };
                let limits = frozen.as_ref().map_or(LIMITS, |f| f.limits);
                let profile = frozen.as_ref().map_or_else(|_| forge::DEFAULT_PROFILE.to_string(), |f| f.profile.clone());
                let decks = if attempts >= max_attempts && engine == "forge" {
                    Err(format!(
                        "written off: handed to the Forge worker {attempts} times without a result coming back (it restarted, or the network \
                         failed each time)"
                    ))
                } else if attempts >= max_attempts {
                    Err(format!(
                        "written off without playing it again: started {attempts} times and the server stopped each time before its result \
                         was stored. A game isn't replayed after {MAX_ATTEMPTS} such interruptions; isolated game-worker failures are stored separately"
                    ))
                } else {
                    match frozen {
                        Err(why) => Err(format!("{DECK_ERRORS} {why}")),
                        Ok(f) => spec.decks.iter().map(|d| f.lists.get(d).cloned().ok_or_else(|| format!("{DECK_ERRORS} {d}: not in the experiment"))).collect(),
                    }
                };
                jobs.push(Job { experiment: id.clone(), game, spec, limits, decks, profile, retried });
            }
        }
        // Forget the lists of experiments that are finished, cancelled or deleted.
        let mut inner = lock(&self.inner);
        let playing: HashSet<String> = inner.in_flight.iter().map(|(e, _)| e.clone()).collect();
        inner.frozen.retain(|id, _| eligible.contains(id) || playing.contains(id));
        Ok(jobs)
    }

    /// An experiment's frozen lists and limits, or why they can't be read.
    async fn frozen_for(&self, id: &str) -> AppResult<Result<Arc<Frozen>, String>> {
        if let Some(f) = lock(&self.inner).frozen.get(id) {
            return Ok(Ok(Arc::clone(f)));
        }
        let Some(text): Option<String> = sqlx::query_scalar("SELECT spec FROM lab_experiments WHERE id = ?").bind(id).fetch_optional(&self.pool).await? else {
            return Ok(Err("the experiment is gone".into()));
        };
        let spec: ExperimentSpec = match serde_json::from_str(&text) {
            Ok(s) => s,
            Err(e) => return Ok(Err(format!("unreadable experiment: {e}"))),
        };
        let mut lists = HashMap::new();
        let profile = spec.engines.profile().to_string();
        for list in std::iter::once(spec.base).chain(spec.variant).chain(spec.entrants).chain(spec.opponents.into_iter().map(|o| o.list)) {
            lists.insert(list.id.clone(), Arc::new(list));
        }
        let frozen = Arc::new(Frozen { lists, limits: spec.limits, profile });
        lock(&self.inner).frozen.insert(id.to_string(), Arc::clone(&frozen));
        Ok(Ok(frozen))
    }

    /// Hand Forge games out until none is left to start or playing (tests).
    #[cfg(test)]
    pub(crate) async fn drain_forge(self: &Arc<Self>) {
        loop {
            self.forge_tick().await.unwrap();
            let idle = {
                let inner = lock(&self.inner);
                inner.forge_busy == 0 && inner.tasks == 0
            };
            if idle && self.next_jobs_for("forge", 1).await.unwrap().is_empty() {
                return;
            }
            let _ = tokio::time::timeout(Duration::from_millis(50), self.forge_wake.notified()).await;
        }
    }

    /// Play until nothing is left to start or running (tests).
    #[cfg(test)]
    pub(crate) async fn drain(self: &Arc<Self>) {
        loop {
            self.tick().await.unwrap();
            let idle = {
                let inner = lock(&self.inner);
                inner.in_flight.is_empty() && inner.tasks == 0
            };
            if idle && self.next_jobs(1).await.unwrap().is_empty() {
                return;
            }
            let _ = tokio::time::timeout(Duration::from_millis(100), self.wake.notified()).await;
        }
    }
}

/// The error of a hung game's retry while its first thread is still busy.
const STILL_HUNG: &str = "hung: stuck inside one engine or AI step, and still stuck after the run's other games had played, so it wasn't played \
     again (a second try would only hang a second thread)";

/// Put a game the machine cut short back in the queue, once: it plays again after the experiment's
/// other games. Its attempts start again (the first try did end, so it isn't a crash). Only while
/// the experiment is queued or running, and only a game not put back before: false otherwise (then
/// store its result).
pub async fn defer(pool: &SqlitePool, experiment: &str, game: &str) -> AppResult<bool> {
    let n = sqlx::query(
        "UPDATE lab_experiment_games SET retried = 1, attempts = 0
         WHERE experiment_id = ? AND game = ? AND result IS NULL AND retried = 0
           AND EXISTS (SELECT 1 FROM lab_experiments e WHERE e.id = ? AND e.status IN ('queued','running'))",
    )
    .bind(experiment)
    .bind(game)
    .bind(experiment)
    .execute(pool)
    .await?
    .rows_affected();
    Ok(n > 0)
}

/// When a run's summary is rewritten as its results come in (2026-11-02). Rewriting it reads and
/// parses every game of the run (and fits strengths for a versus run), so doing that for every
/// result made a long run quadratic, and it held the database's one writer while it worked.
/// Progress (`games_done`) is still counted exactly with each result. The summary is rewritten
/// after [`BATCH_GAMES`] more results, or once [`BATCH_INTERVAL`] has passed since the last one
/// (or ten times what that one took, for a big run), and always at an engine's last game, the
/// run's last game and for a run no longer queued or running.
const BATCH_GAMES: i64 = 25;
const BATCH_INTERVAL: Duration = Duration::from_secs(5);

/// The last summary this process wrote for a run.
#[derive(Default)]
struct Batch {
    at: Option<Instant>,
    done: i64,
    took: Duration,
}

/// One per run, so a run's summaries are worked out one at a time.
static BATCHES: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<Batch>>>>> = LazyLock::new(Default::default);

/// Where a run stood just after a result was stored.
pub(super) struct Stored {
    pub done: i64,
    pub total: i64,
    pub status: String,
    /// Games of the stored game's engine still without a result.
    pub engine_left: bool,
}

/// Store one game's result line and count it in the run's progress, in one short transaction;
/// then rewrite the run's summary when one is due, outside it ([`summarize`]), finishing the run
/// with its last game. Only a game with no result yet is written, so a repeat is a no-op. Returns
/// whether anything was written (false: stored before, or the experiment was deleted).
pub async fn store(pool: &SqlitePool, experiment: &str, game: &str, result: &GameResult) -> AppResult<bool> {
    // How long storing a result holds the database's one writer (perf.rs).
    let timing = crate::perf::Job::frequent("lab result store", Duration::from_secs(1));
    let stored = store_result(pool, experiment, game, result).await;
    timing.finish(&stored, "one game");
    let Some(stored) = stored? else { return Ok(false) };
    // The result is in either way; a summary that fails is caught up by the next, or at startup.
    if let Err(e) = summarize_batched(pool, experiment, &stored).await {
        tracing::warn!(experiment, error = %e, "lab: rewriting a run's summary failed; the next result tries again");
    }
    Ok(true)
}

async fn store_result(pool: &SqlitePool, experiment: &str, game: &str, result: &GameResult) -> AppResult<Option<Stored>> {
    let mut tx = pool.begin().await?;
    let written = sqlx::query("UPDATE lab_experiment_games SET result = ?, end_kind = ?, finished_at = ? WHERE experiment_id = ? AND game = ? AND result IS NULL")
        .bind(result.to_line())
        .bind(result.end.as_str())
        .bind(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .bind(experiment)
        .bind(game)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if written == 0 {
        return Ok(None);
    }
    let progress: Option<(i64, i64, String)> = sqlx::query_as(
        "UPDATE lab_experiments SET games_done = games_done + 1, updated_at = ? WHERE id = ? RETURNING games_done, games_total, status",
    )
    .bind(now())
    .bind(experiment)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((done, total, status)) = progress else { return Ok(None) };
    let engine_left: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM lab_experiment_games WHERE experiment_id = ? AND result IS NULL
         AND engine = (SELECT engine FROM lab_experiment_games WHERE experiment_id = ? AND game = ?))",
    )
    .bind(experiment)
    .bind(experiment)
    .bind(game)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(Stored { done, total, status, engine_left }))
}

/// Rewrite a run's summary after a result, when one is due ([`BATCH_GAMES`]).
pub(super) async fn summarize_batched(pool: &SqlitePool, experiment: &str, s: &Stored) -> AppResult<()> {
    // A cancelled run only gets results from games that were already playing, so its summary
    // isn't final yet (`settle` makes it so once the last is in). Rewrite it inside an immediate
    // transaction, as the cancel does, never from a read made before some other change.
    if !matches!(s.status.as_str(), "queued" | "running") {
        lock(&BATCHES).remove(experiment);
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        refresh(&mut tx, experiment, false).await?;
        tx.commit().await?;
        return Ok(());
    }
    let must = s.done >= s.total || !s.engine_left;
    let batch = Arc::clone(lock(&BATCHES).entry(experiment.to_string()).or_default());
    let mut b = if must {
        batch.lock().await
    } else {
        // One is being worked out now; a later result catches up.
        let Ok(b) = batch.try_lock() else { return Ok(()) };
        b
    };
    let due = must || b.at.is_none_or(|at| s.done - b.done >= BATCH_GAMES || at.elapsed() >= BATCH_INTERVAL.max(b.took * 10));
    if due {
        // Every attempt counts toward the wait, written or not, so a busy run isn't summarized
        // again with every result.
        let started = Instant::now();
        let written = summarize(pool, experiment).await;
        *b = Batch { at: Some(Instant::now()), done: s.done, took: started.elapsed() };
        written?;
    }
    drop(b);
    if must && s.done >= s.total {
        lock(&BATCHES).remove(experiment);
    }
    Ok(())
}

/// Rewrite a queued or running run's summary from its games as they are now, without holding the
/// database's writer while it's worked out: read the games, summarize them on a low-priority
/// thread, then write in a short transaction ([`write_summary`] says when it's written). Returns
/// whether it wrote.
pub(crate) async fn summarize(pool: &SqlitePool, experiment: &str) -> AppResult<bool> {
    let timing = crate::perf::Job::frequent("lab summary", Duration::from_secs(2));
    let wrote = async {
        let mut read = pool.begin().await?;
        let inputs = summary_inputs(&mut read, experiment).await?;
        read.rollback().await?;
        // Only a run still playing: a cancelled one's summary is settled in its own transaction.
        let Some(inputs) = inputs.filter(|i| matches!(i.status.as_str(), "queued" | "running")) else { return Ok(false) };
        let seen = Seen { status: inputs.status.clone(), counted: inputs.counted, total: inputs.total };
        let made = summarize_off_thread(inputs, false).await?;
        let mut tx = pool.begin().await?;
        let wrote = write_summary(&mut tx, experiment, &made, Some(&seen)).await?;
        tx.commit().await?;
        AppResult::Ok(wrote)
    }
    .await;
    timing.finish(&wrote, "one run");
    wrote
}

/// Clears an experiment's stored phase games (bind 2, and again bind 3) that came from a build other
/// than the current one (engine, card data, runner: binds 4 to 6) and whose pod partner is
/// unplayed or from yet another build, while the experiment is queued or running. A cleared game
/// starts its attempts again, unless it was written off for them (bind 1). A result line that
/// isn't valid JSON is never read as JSON (CASE evaluates in order; WHERE terms needn't) and is
/// left alone: it is an unscored error from an unknown build. Forge games are never cleared: their
/// build is the Forge worker's, and a "both" experiment's Forge half is a separate summary.
// Materialize parsed rows once and expose the pod key so SQLite can index the pair join.
// Inlining both CTE references makes a large startup scan quadratic under the writer lock.
const SPLIT_PODS: &str = "WITH b AS MATERIALIZED (
        SELECT ord, ord / 2 AS pod, result IS NULL AS pending, result IS NOT NULL AND json_valid(result) AS readable,
               CASE WHEN json_valid(result) THEN json_extract(result, '$.engine') END AS engine,
               CASE WHEN json_valid(result) THEN json_extract(result, '$.card_data') END AS card_data,
               CASE WHEN json_valid(result) THEN json_extract(result, '$.runner') END AS runner
        FROM lab_experiment_games WHERE experiment_id = ? AND engine = 'phase'
    )
    UPDATE lab_experiment_games
    SET result = NULL, end_kind = NULL, finished_at = NULL, attempts = CASE WHEN attempts >= ? THEN attempts ELSE 0 END
    WHERE experiment_id = ? AND engine = 'phase'
      AND NOT EXISTS (SELECT 1 FROM lab_execution_runs r WHERE r.experiment_id=lab_experiment_games.experiment_id AND r.comparison=0 AND r.cancelled_at IS NULL)
      AND EXISTS (SELECT 1 FROM lab_experiments e WHERE e.id = lab_experiment_games.experiment_id AND e.status IN ('queued','running'))
      AND ord IN (
        SELECT x.ord FROM b x JOIN b p ON p.pod = x.pod AND p.ord != x.ord
        WHERE x.readable AND (x.engine IS NOT ? OR x.card_data IS NOT ? OR x.runner IS NOT ?)
          AND (p.pending OR (p.readable AND (p.engine IS NOT x.engine OR p.card_data IS NOT x.card_data OR p.runner IS NOT x.runner)))
      )";

/// Recount an experiment's games and rewrite its summary, inside the caller's transaction; a
/// queued or running experiment whose last game is in becomes done (or failed, when no game could
/// be scored). `settled`: no game of the experiment is claimed or playing, so a cancelled
/// experiment's summary is final. A summary is final only when no later game can change it.
pub async fn refresh(conn: &mut SqliteConnection, experiment: &str, settled: bool) -> AppResult<()> {
    let Some(inputs) = summary_inputs(conn, experiment).await? else { return Ok(()) };
    let made = summarize_off_thread(inputs, settled).await?;
    write_summary(conn, experiment, &made, None).await?;
    Ok(())
}

/// A run's settings and games as they stood at one moment.
pub(super) struct SummaryInputs {
    pub total: i64,
    pub status: String,
    /// `games_done` as stored.
    pub counted: i64,
    mode: Option<String>,
    pod: usize,
    engines: Option<String>,
    entrants: Vec<(String, String)>,
    rows: Vec<(i64, String, Option<String>, String)>,
}

/// What a summary made outside a transaction was made from; it's written only if these still hold.
pub(super) struct Seen {
    pub status: String,
    pub counted: i64,
    pub total: i64,
}

pub(super) async fn summary_inputs(conn: &mut SqliteConnection, experiment: &str) -> AppResult<Option<SummaryInputs>> {
    let row: Option<(i64, String, i64, Option<String>, Option<i64>, Option<String>)> = sqlx::query_as(
        "SELECT games_total, status, games_done, json_extract(spec, '$.mode'), json_extract(spec, '$.pod'), json_extract(spec, '$.engines.mode')
           FROM lab_experiments WHERE id = ?",
    )
    .bind(experiment)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((total, status, counted, mode, pod, engines)) = row else { return Ok(None) };
    let rows: Vec<(i64, String, Option<String>, String)> =
        sqlx::query_as("SELECT ord, spec, result, engine FROM lab_experiment_games WHERE experiment_id = ? ORDER BY ord")
            .bind(experiment)
            .fetch_all(&mut *conn)
            .await?;
    let entrants: Vec<(String, String)> = if matches!(mode.as_deref(), Some("versus" | "tournament")) {
        sqlx::query_as(
            "SELECT json_extract(value, '$.id'), json_extract(value, '$.label') FROM lab_experiments, json_each(lab_experiments.spec, '$.entrants')
             WHERE lab_experiments.id = ? ORDER BY CAST(key AS INTEGER)",
        )
        .bind(experiment)
        .fetch_all(&mut *conn)
        .await?
    } else {
        vec![]
    };
    Ok(Some(SummaryInputs { total, status, counted, mode, pod: usize::try_from(pod.unwrap_or(4)).unwrap_or(4), engines, entrants, rows }))
}

/// A summary worked out, ready to write.
pub(super) struct Made {
    done: i64,
    summary: String,
    summary_forge: Option<String>,
    status: String,
    error: Option<String>,
    /// The run's last game is in: it finishes now.
    finishes: bool,
}

/// Work a summary out on its own thread, below the server's priority, so neither the async
/// runtime nor requests wait on it.
async fn summarize_off_thread(inputs: SummaryInputs, settled: bool) -> AppResult<Made> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("lab summary".into())
        .spawn(move || {
            lower_priority();
            let _ = tx.send(make_summary(&inputs, settled));
        })
        .map_err(anyhow::Error::from)?;
    rx.await.map_err(|_| anyhow::anyhow!("working out a lab summary stopped part way"))?
}

pub(super) fn make_summary(i: &SummaryInputs, settled: bool) -> AppResult<Made> {
    let done = i.rows.iter().filter(|r| r.2.is_some()).count() as i64;
    let complete = done >= i.total;
    let cancelled_settled = i.status == "cancelled" && settled;
    let mode = i.mode.as_deref();
    // One engine's games, summarized as the mode wants; final when none of them can still change.
    let summarize_part = |part: &[&(i64, String, Option<String>, String)]| -> Summary {
        let part_final = part.iter().all(|r| r.2.is_some()) || cancelled_settled;
        match mode {
            Some("versus" | "tournament") => {
                let games: Vec<(String, Option<String>)> = part.iter().map(|(_, spec, result, _)| (spec.clone(), result.clone())).collect();
                let mut summary = stats::summarize_versus(&games, &i.entrants, i.pod, part_final);
                if mode == Some("tournament") {
                    summary.method = stats::TOURNAMENT_METHOD.into();
                }
                summary
            }
            other => {
                let outcomes: Vec<Outcome> = part.iter().filter_map(|(ord, spec, result, _)| Outcome::from_row(*ord, spec, result.as_deref())).collect();
                let mut s = stats::summarize(&outcomes, part_final);
                if other == Some("solo") {
                    s.verdict = stats::solo_verdict(&s.base, i.pod, part_final);
                    s.method = stats::SOLO_METHOD.into();
                }
                s
            }
        }
    };
    let all: Vec<&(i64, String, Option<String>, String)> = i.rows.iter().collect();
    // A "both" experiment keeps its phase half in `summary` and its Forge half in `summary_forge`;
    // any other keeps its one engine's games in `summary`.
    let (summary, summary_forge) = if i.engines.as_deref() == Some("both") {
        let phase: Vec<_> = all.iter().copied().filter(|r| r.3 == "phase").collect();
        let forge: Vec<_> = all.iter().copied().filter(|r| r.3 == "forge").collect();
        (summarize_part(&phase), Some(summarize_part(&forge)))
    } else {
        (summarize_part(&all), None)
    };
    let scored = summary.scored_games() + summary_forge.as_ref().map_or(0, Summary::scored_games);
    let active = i.status == "queued" || i.status == "running";
    let (status, error) = if active && complete {
        if scored == 0 {
            let first = i.rows.iter().filter_map(|(_, _, r, _)| serde_json::from_str::<yama_play::lab::GameResult>(r.as_deref()?).ok()?.error).next();
            ("failed".to_string(), Some(format!("No game ended with a scored result{}", first.map(|e| format!(". First error: {e}")).unwrap_or_default())))
        } else {
            ("done".to_string(), None)
        }
    } else {
        (i.status.clone(), None)
    };
    Ok(Made {
        done,
        summary: serde_json::to_string(&summary).map_err(anyhow::Error::from)?,
        summary_forge: summary_forge.as_ref().map(serde_json::to_string).transpose().map_err(anyhow::Error::from)?,
        status,
        error,
        finishes: active && complete,
    })
}

/// Write a summary. One made outside a transaction (`seen`) is written only while the run has the
/// status and games planned it was read with and no result has been cleared since (a replayed
/// pod); later results may have come in, so it never touches the exact progress count. Finishing
/// a run needs exactly the results it was read with. Returns whether it wrote.
pub(super) async fn write_summary(conn: &mut SqliteConnection, experiment: &str, m: &Made, seen: Option<&Seen>) -> AppResult<bool> {
    let n = sqlx::query(
        "UPDATE lab_experiments SET summary = ?1, summary_forge = ?2, status = ?3, error = IFNULL(?4, error), updated_at = ?5,
            finished_at = CASE WHEN ?6 AND finished_at IS NULL THEN ?5 ELSE finished_at END,
            games_done = CASE WHEN ?9 OR ?6 THEN ?7 ELSE games_done END
         WHERE id = ?8 AND (?9 OR (status = ?10 AND games_total = ?11 AND (games_done = ?12 OR (NOT ?6 AND games_done > ?12))))",
    )
    .bind(&m.summary)
    .bind(&m.summary_forge)
    .bind(&m.status)
    .bind(&m.error)
    .bind(now())
    .bind(m.finishes)
    .bind(m.done)
    .bind(experiment)
    .bind(seen.is_none())
    .bind(seen.map(|s| s.status.as_str()))
    .bind(seen.map(|s| s.total))
    .bind(seen.map(|s| s.counted))
    .execute(&mut *conn)
    .await?
    .rows_affected();
    Ok(n > 0)
}

/// Run the calling thread below the server's own priority (nice 10), so lab work never takes CPU
/// from requests. On Linux a thread's niceness is its own; the threads it starts inherit it.
#[cfg(target_os = "linux")]
pub(crate) fn lower_priority() {
    // SAFETY: setpriority only reads its arguments; `who` 0 is the calling thread on Linux.
    if unsafe { libc::setpriority(libc::PRIO_PROCESS, 0, 10) } != 0 {
        tracing::debug!(error = %std::io::Error::last_os_error(), "lab: couldn't lower a thread's priority");
    }
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn lower_priority() {}

#[cfg(test)]
mod tests {
    use super::*;

    fn exit(state: &Arc<AtomicU8>, stuck: &Arc<AtomicUsize>) -> ThreadExit {
        ThreadExit { state: Arc::clone(state), stuck: Arc::clone(stuck), game: "g".into() }
    }

    #[test]
    fn a_written_off_thread_frees_its_place_when_it_ends() {
        let (state, stuck) = (Arc::new(AtomicU8::new(RUNNING)), Arc::new(AtomicUsize::new(0)));
        let thread = exit(&state, &stuck);
        assert!(write_off(&state, &stuck));
        assert_eq!(stuck.load(Ordering::SeqCst), 1, "a hung thread holds a place");
        drop(thread);
        assert_eq!(stuck.load(Ordering::SeqCst), 0);
        assert_eq!(state.load(Ordering::SeqCst), FINISHED);
    }

    #[test]
    fn a_game_that_finishes_first_is_never_counted_as_stuck() {
        let (state, stuck) = (Arc::new(AtomicU8::new(RUNNING)), Arc::new(AtomicUsize::new(0)));
        drop(exit(&state, &stuck));
        assert!(!write_off(&state, &stuck));
        assert_eq!(stuck.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn racing_ends_and_write_offs_always_balance() {
        for _ in 0..2_000 {
            let (state, stuck) = (Arc::new(AtomicU8::new(RUNNING)), Arc::new(AtomicUsize::new(0)));
            let thread = exit(&state, &stuck);
            let ender = std::thread::spawn(move || drop(thread));
            let (s, k) = (Arc::clone(&state), Arc::clone(&stuck));
            let watcher = std::thread::spawn(move || write_off(&s, &k));
            ender.join().unwrap();
            watcher.join().unwrap();
            assert_eq!(stuck.load(Ordering::SeqCst), 0);
        }
    }
}
