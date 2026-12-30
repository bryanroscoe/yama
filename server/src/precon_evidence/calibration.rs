//! How much does a simulation tell us about real tables? A time-split test (ARCHITECTURE.md,
//! "Precon evidence from datasets").
//!
//! Freeze what was known at a split date: each precon's real-game rate from the snapshots up to
//! then, and each simulation source's strengths. Then predict the rate each precon showed on the
//! games played after the split, which nothing at the split had seen. Four predictors are scored
//! on the same precons: real games alone, the simulation alone (its log strength mapped to a rate
//! by a regression fitted on pre-split data only), the current meta rank's even split of
//! percentiles (ranks only), and the candidate rating v2, which weights the real rate and the
//! mapped simulation by their precision. The gate: v2 ships only if it beats real games alone
//! on the held-out games with a bootstrap interval clear of zero.
use serde::Serialize;

/// Fewest held-out games a precon needs to be a test case.
pub const MIN_HOLDOUT_GAMES: u64 = 20;
/// Fewest test cases before any score is reported.
pub const MIN_CASES: usize = 8;
const BOOTSTRAP: usize = 1000;
/// Floor on the simulation's own error variance, in squared points, so a lucky fit never
/// claims a perfect simulation.
const MIN_SIM_VARIANCE: f64 = 1.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Real {
    /// Percent.
    pub rate: f64,
    /// Games behind it.
    pub effective_games: f64,
}
impl Real {
    /// Sampling variance of the rate in squared points.
    /// Sampling variance in squared points, with one pseudo-win and one pseudo-loss so a 0% or
    /// 100% rate on few games is never treated as exact. The source's rates are normalised, so
    /// this is a plug-in approximation, not measured precision.
    pub fn variance(&self) -> f64 {
        let n = self.effective_games.max(1.0);
        let p = (self.rate / 100.0 * n + 1.0) / (n + 2.0);
        1e4 * p * (1.0 - p) / n
    }
}

/// Fewest recorded stock games before a precon is ranked and placed against the field. Both read
/// the source's all-time record, every game at full weight (`precon_evidence::record`).
pub const MIN_STANDING_GAMES: f64 = 40.0;
/// The spread is never read as less than this many points, so a quiet sample can't make every
/// small difference look real.
const MIN_SPREAD: f64 = 1.0;
const Z90: f64 = 1.644_853_626_951_472_2;

/// The precons with enough stock games to place: their average, and how far real strengths
/// spread around it once each precon's own sampling noise is taken out of what was observed.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Field {
    /// Percent, weighted by games.
    pub mean: f64,
    /// One standard deviation of real strength, in points.
    pub spread: f64,
    pub precons: usize,
}

/// Where a precon's real games put it against the field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Standing {
    /// Clearly above the average precon.
    Ahead,
    /// Not told apart from the average precon. Most are here: precons sit close together and
    /// few have the games to show a difference.
    Pack,
    /// Clearly below the average precon.
    Behind,
    /// Under [`MIN_STANDING_GAMES`] games: not placed.
    Thin,
}

/// The field of precons with at least [`MIN_STANDING_GAMES`] games (`effective_games` here), or None under
/// [`MIN_CASES`] of them.
pub fn field(reals: &[Real]) -> Option<Field> {
    let known: Vec<&Real> = reals.iter().filter(|r| r.effective_games >= MIN_STANDING_GAMES).collect();
    if known.len() < MIN_CASES {
        return None;
    }
    let n = known.len() as f64;
    let games: f64 = known.iter().map(|r| r.effective_games).sum();
    let mean = known.iter().map(|r| r.rate * r.effective_games).sum::<f64>() / games;
    let observed = known.iter().map(|r| (r.rate - mean).powi(2)).sum::<f64>() / (n - 1.0);
    let noise = known.iter().map(|r| r.variance()).sum::<f64>() / n;
    Some(Field { mean, spread: (observed - noise).max(MIN_SPREAD * MIN_SPREAD).sqrt(), precons: known.len() })
}

/// A precon's standing: its rate is pulled toward the field's average by how few games it has
/// (few games say little, and the best-looking records are partly luck), and it stands ahead or
/// behind only when the 90% interval of what is left clears the average.
pub fn standing(real: Real, field: &Field) -> Standing {
    if real.effective_games < MIN_STANDING_GAMES {
        return Standing::Thin;
    }
    let (noise, spread) = (real.variance(), field.spread * field.spread);
    let weight = spread / (spread + noise);
    let rate = field.mean + weight * (real.rate - field.mean);
    let sd = (weight * noise).sqrt();
    if rate - Z90 * sd > field.mean {
        Standing::Ahead
    } else if rate + Z90 * sd < field.mean {
        Standing::Behind
    } else {
        Standing::Pack
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Case {
    pub precon: String,
    /// What the snapshots up to the split said.
    pub train: Option<Real>,
    /// Implied rate on the games after the split, and how many.
    pub holdout: Option<(f64, u64)>,
    /// The simulation's strength (1 = its field's geometric mean).
    pub sim: Option<f64>,
}

/// The simulation's log strength mapped to a real rate: rate ≈ intercept + slope · ln(strength).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Mapping {
    pub intercept: f64,
    pub slope: f64,
    /// The simulation's own error in squared points, after the real rates' sampling noise.
    pub sim_variance: f64,
    pub precons: usize,
}
impl Mapping {
    pub fn rate(&self, strength: f64) -> f64 {
        (self.intercept + self.slope * strength.ln()).clamp(0.0, 100.0)
    }
}

/// Real rate and mapped simulation, weighted by precision; the variance of the result.
pub fn combine(real: Option<Real>, sim: Option<f64>, m: Option<&Mapping>) -> Option<(f64, f64)> {
    let sim = sim.zip(m).map(|(s, m)| (m.rate(s), m.sim_variance));
    match (real, sim) {
        (Some(r), Some((s, vs))) => {
            let (wr, ws) = (1.0 / r.variance(), 1.0 / vs);
            Some(((wr * r.rate + ws * s) / (wr + ws), 1.0 / (wr + ws)))
        }
        (Some(r), None) => Some((r.rate, r.variance())),
        (None, Some((s, vs))) => Some((s, vs)),
        (None, None) => None,
    }
}

/// Real rate fitted on log strength, over precons with both ([`fit`]).
pub fn mapping(cases: &[Case]) -> Option<Mapping> {
    let points: Vec<(Vec<f64>, Real)> = cases
        .iter()
        .filter_map(|c| {
            let (r, s) = (c.train?, c.sim?);
            (s > 0.0).then(|| (vec![s.ln()], r))
        })
        .collect();
    let f = fit(&points)?;
    Some(Mapping { intercept: f.coefficients[0], slope: f.coefficients[1], sim_variance: f.variance, precons: f.precons })
}

/// Real rate regressed on one or more predictors (the simulation's log strength, a commander's
/// win share on another service): rate ≈ coefficients · (1, predictors…).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Fit {
    /// Intercept first, then one per predictor.
    pub coefficients: Vec<f64>,
    /// The predictors' own error in squared points, after the real rates' sampling noise.
    pub variance: f64,
    pub precons: usize,
}
impl Fit {
    pub fn rate(&self, x: &[f64]) -> f64 {
        let (intercept, slopes) = self.coefficients.split_first().expect("a fit has an intercept");
        (intercept + slopes.iter().zip(x).map(|(b, x)| b * x).sum::<f64>()).clamp(0.0, 100.0)
    }
}

fn weight(r: &Real) -> f64 {
    1.0 / (r.variance() + MIN_SIM_VARIANCE)
}

/// Solve `a · x = b` by Gaussian elimination with partial pivoting; `None` when singular. What
/// rounding leaves of a constant predictor's pivot grows with its scale, so the cutoff does too.
fn solve(mut a: Vec<Vec<f64>>, mut b: Vec<f64>) -> Option<Vec<f64>> {
    let n = b.len();
    let scale: Vec<f64> = (0..n).map(|i| a[i][i].abs()).collect();
    for col in 0..n {
        let pivot = (col..n).max_by(|&i, &j| a[i][col].abs().total_cmp(&a[j][col].abs()))?;
        if a[pivot][col].abs() <= 1e-10 * scale[col] {
            return None;
        }
        a.swap(col, pivot);
        b.swap(col, pivot);
        for row in col + 1..n {
            let f = a[row][col] / a[col][col];
            for k in col..n {
                a[row][k] -= f * a[col][k];
            }
            b[row] -= f * b[col];
        }
    }
    let mut x = vec![0.0; n];
    for row in (0..n).rev() {
        let tail: f64 = (row + 1..n).map(|k| a[row][k] * x[k]).sum();
        x[row] = (b[row] - tail) / a[row][row];
    }
    x.iter().all(|v| v.is_finite()).then_some(x)
}

/// Least squares of real rate on the predictors, each point weighted by its sampling variance plus
/// `extra`: the coefficients, and the weighted sum of squared residuals.
fn weighted_fit(points: &[(Vec<f64>, Real)], extra: f64) -> Option<(Vec<f64>, f64)> {
    let k = 1 + points.first()?.0.len();
    let mut a = vec![vec![0.0; k]; k];
    let mut b = vec![0.0; k];
    for (x, r) in points {
        let w = 1.0 / (r.variance() + extra);
        let at = |i: usize| if i == 0 { 1.0 } else { x[i - 1] };
        for i in 0..k {
            b[i] += w * at(i) * r.rate;
            for j in 0..k {
                a[i][j] += w * at(i) * at(j);
            }
        }
    }
    let c = solve(a, b)?;
    let q = points
        .iter()
        .map(|(x, r)| {
            let predicted = c[0] + c[1..].iter().zip(x).map(|(b, x)| b * x).sum::<f64>();
            (r.rate - predicted).powi(2) / (r.variance() + extra)
        })
        .sum();
    Some((c, q))
}

/// Real rate fitted on the predictors, with the predictors' own error measured beside it: the
/// variance which, added to each point's sampling noise, makes the residuals as large as they
/// should be (Paule and Mandel's estimator), never under [`MIN_SIM_VARIANCE`]. Until 29 Dec 2026
/// the error was the plain residual spread less the plain average noise. A few thinly played
/// precons' noise swamped it, so it always read as the floor: on that day's data 1.0 where the
/// simulation's own error was about 6, which let the simulation outweigh hundreds of real games.
///
/// Every point needs the same number of predictors; too few points (fewer than [`MIN_CASES`] or
/// than the coefficients need) give `None`.
pub fn fit(points: &[(Vec<f64>, Real)]) -> Option<Fit> {
    let k = 1 + points.first()?.0.len();
    if points.len() < MIN_CASES.max(k + 2) || points.iter().any(|(x, _)| x.len() + 1 != k || x.iter().any(|v| !v.is_finite())) {
        return None;
    }
    let expected = (points.len() - k) as f64;
    let (mut lo, mut hi) = (MIN_SIM_VARIANCE, 1e4);
    // The residual sum only falls as the variance grows, so halve the range around the match.
    if weighted_fit(points, lo)?.1 <= expected {
        hi = lo;
    }
    while hi - lo > 1e-3 {
        let mid = (lo + hi) / 2.0;
        if weighted_fit(points, mid)?.1 > expected {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let (coefficients, _) = weighted_fit(points, hi)?;
    Some(Fit { coefficients, variance: hi, precons: points.len() })
}

/// Leave-one-out error: each point predicted by a fit on all the others, squared and weighted like
/// the fit. `None` when any refit fails.
pub fn loo_error(points: &[(Vec<f64>, Real)]) -> Option<f64> {
    let mut total = 0.0;
    let mut weights = 0.0;
    for i in 0..points.len() {
        let rest: Vec<(Vec<f64>, Real)> = points.iter().enumerate().filter(|(j, _)| *j != i).map(|(_, p)| p.clone()).collect();
        let f = fit(&rest)?;
        let (x, r) = &points[i];
        let w = weight(r);
        total += w * (r.rate - f.rate(x)).powi(2);
        weights += w;
    }
    (weights > 0.0).then(|| total / weights)
}

/// A predictor's own error from its leave-one-out error, after the real rates' sampling noise, with
/// the same floor as [`fit`]. Out of sample, so it carries the fit's own uncertainty too: an in-sample
/// residual would let a never-played precon look surer than one with hundreds of stock games.
pub fn loo_variance(points: &[(Vec<f64>, Real)]) -> Option<f64> {
    let error = loo_error(points)?;
    // Weighted like the error, so thinly played precons can't swamp the noise they barely add to it.
    let weights: f64 = points.iter().map(|(_, r)| weight(r)).sum();
    let noise = points.iter().map(|(_, r)| weight(r) * r.variance()).sum::<f64>() / weights;
    Some((error - noise).max(MIN_SIM_VARIANCE))
}

/// Average ranks (ties share the mean rank).
fn ranks(xs: &[f64]) -> Vec<f64> {
    let mut idx: Vec<usize> = (0..xs.len()).collect();
    idx.sort_by(|&a, &b| xs[a].total_cmp(&xs[b]));
    let mut out = vec![0.0; xs.len()];
    let mut i = 0;
    while i < idx.len() {
        let mut j = i + 1;
        while j < idx.len() && xs[idx[j]] == xs[idx[i]] {
            j += 1;
        }
        let r = (i + j - 1) as f64 / 2.0;
        for &k in &idx[i..j] {
            out[k] = r;
        }
        i = j;
    }
    out
}

pub fn spearman(a: &[f64], b: &[f64]) -> Option<f64> {
    if a.len() < 3 {
        return None;
    }
    let (ra, rb) = (ranks(a), ranks(b));
    let n = a.len() as f64;
    let (ma, mb) = (ra.iter().sum::<f64>() / n, rb.iter().sum::<f64>() / n);
    let cov: f64 = ra.iter().zip(&rb).map(|(x, y)| (x - ma) * (y - mb)).sum();
    let va: f64 = ra.iter().map(|x| (x - ma).powi(2)).sum();
    let vb: f64 = rb.iter().map(|y| (y - mb).powi(2)).sum();
    (va > 0.0 && vb > 0.0).then(|| cov / (va * vb).sqrt())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Score {
    pub predictor: &'static str,
    pub spearman: Option<f64>,
    /// 90% bootstrap interval over precons.
    pub spearman_ci: Option<[f64; 2]>,
    /// Held-out error, weighted by held-out games, in squared points; ranks-only predictors have none.
    pub mse: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Evaluation {
    /// Precons with a pre-split real rate, a simulated strength and enough held-out games.
    pub cases: usize,
    pub held_out_games: u64,
    pub mapping: Option<Mapping>,
    pub scores: Vec<Score>,
    /// v2's held-out error minus real-only's, with its 90% bootstrap interval; negative is better.
    pub v2_minus_real: Option<(f64, [f64; 2])>,
    pub gate_passed: bool,
    pub verdict: String,
}

/// A deterministic pseudo-random stream (xorshift), so reports reproduce exactly.
struct Rng(u64);
impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

fn mse(pred: &[f64], y: &[f64], w: &[f64]) -> f64 {
    let total: f64 = w.iter().sum();
    pred.iter().zip(y).zip(w).map(|((p, y), w)| w * (p - y).powi(2)).sum::<f64>() / total
}

fn percentile(xs: &mut [f64], q: f64) -> f64 {
    xs.sort_by(f64::total_cmp);
    xs[((xs.len() - 1) as f64 * q).round() as usize]
}

/// Score every predictor on the precons that have all three pieces.
pub fn evaluate(all: &[Case]) -> Evaluation {
    let mapping = mapping(all);
    let cases: Vec<&Case> = all
        .iter()
        .filter(|c| c.train.is_some() && c.sim.is_some() && c.holdout.is_some_and(|h| h.1 >= MIN_HOLDOUT_GAMES))
        .collect();
    let held_out_games = cases.iter().map(|c| c.holdout.unwrap().1).sum();
    let empty = |verdict: String| Evaluation {
        cases: cases.len(),
        held_out_games,
        mapping,
        scores: vec![],
        v2_minus_real: None,
        gate_passed: false,
        verdict,
    };
    let Some(m) = mapping else {
        return empty(format!(
            "Too few precons have both a real rate and a simulated strength to map one onto the other (needs {MIN_CASES})."
        ));
    };
    if cases.len() < MIN_CASES {
        return empty(format!(
            "Only {} precons have held-out games after the split; the test needs {MIN_CASES}.",
            cases.len()
        ));
    }
    let y: Vec<f64> = cases.iter().map(|c| c.holdout.unwrap().0).collect();
    let w: Vec<f64> = cases.iter().map(|c| c.holdout.unwrap().1 as f64).collect();
    let real: Vec<f64> = cases.iter().map(|c| c.train.unwrap().rate).collect();
    let sim: Vec<f64> = cases.iter().map(|c| m.rate(c.sim.unwrap())).collect();
    let v2: Vec<f64> = cases.iter().map(|c| combine(c.train, c.sim, Some(&m)).unwrap().0).collect();
    // The meta rank's even split of percentiles, as ranks.
    // The meta rank ranks raw strength, whatever direction the mapping fits.
    let raw: Vec<f64> = cases.iter().map(|c| c.sim.unwrap()).collect();
    let (rr, rs) = (ranks(&real), ranks(&raw));
    let v1: Vec<f64> = rr.iter().zip(&rs).map(|(a, b)| a + b).collect();
    let preds: [(&'static str, &Vec<f64>, bool); 4] = [
        ("real games only", &real, true),
        ("simulation only", &sim, true),
        ("meta rank v1 (even split)", &v1, false),
        ("rating v2 candidate", &v2, true),
    ];

    let mut rng = Rng(0x2545_f491_4f6c_dd1d);
    // Resample the population the reported mapping was fitted on, refit it, then score the
    // resample's held-out members, so the interval describes the same statistic as the gate.
    let fit: Vec<&Case> = all.iter().filter(|c| c.train.is_some() && c.sim.is_some()).collect();
    let mut boot_rho: Vec<Vec<f64>> = vec![Vec::with_capacity(BOOTSTRAP); 4];
    let mut boot_diff = Vec::with_capacity(BOOTSTRAP);
    for _ in 0..BOOTSTRAP {
        let resampled: Vec<Case> = (0..fit.len()).map(|_| fit[rng.below(fit.len())].clone()).collect();
        let Some(mb) = crate::precon_evidence::calibration::mapping(&resampled) else {
            continue;
        };
        let test: Vec<&Case> = resampled
            .iter()
            .filter(|c| c.holdout.is_some_and(|h| h.1 >= MIN_HOLDOUT_GAMES))
            .collect();
        if test.len() < 3 {
            continue;
        }
        let ys: Vec<f64> = test.iter().map(|c| c.holdout.unwrap().0).collect();
        let ws: Vec<f64> = test.iter().map(|c| c.holdout.unwrap().1 as f64).collect();
        let realb: Vec<f64> = test.iter().map(|c| c.train.unwrap().rate).collect();
        let simb: Vec<f64> = test.iter().map(|c| mb.rate(c.sim.unwrap())).collect();
        let rawb: Vec<f64> = test.iter().map(|c| c.sim.unwrap()).collect();
        let v1b: Vec<f64> = ranks(&realb).iter().zip(ranks(&rawb)).map(|(a, b)| a + b).collect();
        let v2b: Vec<f64> = test.iter().map(|c| combine(c.train, c.sim, Some(&mb)).unwrap().0).collect();
        for (k, p) in [&realb, &simb, &v1b, &v2b].into_iter().enumerate() {
            if let Some(r) = spearman(p, &ys) {
                boot_rho[k].push(r);
            }
        }
        boot_diff.push(mse(&v2b, &ys, &ws) - mse(&realb, &ys, &ws));
    }
    if boot_diff.len() < BOOTSTRAP / 2 {
        return empty(format!(
            "Too few resamples could refit the mapping ({} of {BOOTSTRAP}); the test needs more precons with all three pieces.",
            boot_diff.len()
        ));
    }
    let scores = preds
        .iter()
        .zip(boot_rho.iter_mut())
        .map(|((name, p, rates), boot)| Score {
            predictor: name,
            spearman: spearman(p, &y),
            spearman_ci: (boot.len() > 10).then(|| [percentile(boot, 0.05), percentile(boot, 0.95)]),
            mse: rates.then(|| mse(p, &y, &w)),
        })
        .collect();
    let diff = mse(&v2, &y, &w) - mse(&real, &y, &w);
    let ci = [percentile(&mut boot_diff, 0.05), percentile(&mut boot_diff, 0.95)];
    let gate_passed = ci[1] < 0.0;
    let verdict = if gate_passed {
        format!(
            "Rating v2 predicted the held-out games better than real games alone (error {diff:+.2} squared points, 90% interval {:+.2} to {:+.2}).",
            ci[0], ci[1]
        )
    } else if ci[0] > 0.0 {
        format!(
            "Adding the simulation made predictions worse than real games alone (error {diff:+.2} squared points, 90% interval {:+.2} to {:+.2}).",
            ci[0], ci[1]
        )
    } else {
        format!(
            "Adding the simulation made no clear difference to real games alone (error {diff:+.2} squared points, 90% interval {:+.2} to {:+.2}).",
            ci[0], ci[1]
        )
    };
    Evaluation {
        cases: cases.len(),
        held_out_games,
        mapping: Some(m),
        scores,
        v2_minus_real: Some((diff, ci)),
        gate_passed,
        verdict,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_precon_stands_ahead_or_behind_only_when_its_games_show_it() {
        // Sixteen precons around 20%, well sampled, a few points apart.
        let mut reals: Vec<Real> = (0..16).map(|i| Real { rate: 14.0 + 0.8 * i as f64, effective_games: 600.0 }).collect();
        let f = field(&reals).unwrap();
        assert!((f.mean - 20.0).abs() < 1e-9 && f.precons == 16);
        // Observed variance 14.5, of which about 2.7 is each precon's own sampling noise.
        assert!(f.spread > 3.0 && f.spread < 3.8, "noise comes out of the observed spread: {}", f.spread);
        // Far above on many games: ahead. The same rate on a few games: not placed.
        assert_eq!(standing(Real { rate: 30.0, effective_games: 600.0 }, &f), Standing::Ahead);
        assert_eq!(standing(Real { rate: 30.0, effective_games: 20.0 }, &f), Standing::Thin);
        // Ten points up on forty games is what luck alone often gives: still in the pack.
        assert_eq!(standing(Real { rate: 30.0, effective_games: 40.0 }, &f), Standing::Pack);
        assert_eq!(standing(Real { rate: 12.0, effective_games: 600.0 }, &f), Standing::Behind);
        assert_eq!(standing(Real { rate: 20.5, effective_games: 600.0 }, &f), Standing::Pack, "a half point on 600 games is no difference");
        // Thin precons don't move the field.
        reals.push(Real { rate: 90.0, effective_games: 5.0 });
        assert_eq!(field(&reals).unwrap(), f);
        // Too few placed precons: no field, so nothing is placed.
        assert!(field(&reals[..7]).is_none());
        // A sample with no spread beyond noise still gets the floor.
        let flat: Vec<Real> = (0..10).map(|_| Real { rate: 20.0, effective_games: 100.0 }).collect();
        assert!((field(&flat).unwrap().spread - 1.0).abs() < 1e-9);
    }

    fn case(i: usize, truth: f64, noise: f64, sim: f64) -> Case {
        Case {
            precon: format!("p{i}"),
            train: Some(Real {
                rate: truth + noise,
                effective_games: 300.0,
            }),
            holdout: Some((truth - noise, 200)),
            sim: Some(sim),
        }
    }

    #[test]
    fn a_fit_recovers_two_predictors_and_leave_one_out_rewards_the_useful_one() {
        // rate = 10 + 4·a + 0.5·b exactly, with a third predictor that is noise.
        let real = |rate: f64| Real { rate, effective_games: 10_000.0 };
        let wobble = |i: usize| ((i * 37) % 11) as f64 - 5.0;
        let pts: Vec<(Vec<f64>, Real)> =
            (0..20).map(|i| (vec![i as f64 / 4.0, 20.0 + wobble(i)], real(10.0 + i as f64 + 0.5 * (20.0 + wobble(i))))).collect();
        let f = fit(&pts).unwrap();
        assert!((f.coefficients[0] - 10.0).abs() < 1e-6 && (f.coefficients[1] - 4.0).abs() < 1e-6 && (f.coefficients[2] - 0.5).abs() < 1e-6);
        assert_eq!(f.variance, MIN_SIM_VARIANCE, "an exact fit still claims the floor");
        let without: Vec<(Vec<f64>, Real)> = pts.iter().map(|(x, r)| (vec![x[0]], *r)).collect();
        assert!(loo_error(&pts).unwrap() < loo_error(&without).unwrap());
        let noise: Vec<(Vec<f64>, Real)> =
            pts.iter().enumerate().map(|(i, (x, _))| (vec![x[0], wobble(i * 3 + 1)], real(10.0 + 4.0 * x[0]))).collect();
        let plain: Vec<(Vec<f64>, Real)> = noise.iter().map(|(x, r)| (vec![x[0]], *r)).collect();
        assert!(loo_error(&noise).unwrap() >= loo_error(&plain).unwrap() - 1e-9, "a useless predictor doesn't win");
        assert!(fit(&pts[..5]).is_none(), "too few points");
        let flat: Vec<(Vec<f64>, Real)> = (0..10).map(|i| (vec![1.0], real(20.0 + i as f64))).collect();
        assert!(fit(&flat).is_none(), "a constant predictor can't be fitted beside the intercept");
        // Rounding must not pass one off as a predictor either, at any scale.
        for x in [0.4, 40.0, 4000.0] {
            let flat: Vec<(Vec<f64>, Real)> =
                (0..40).map(|i| (vec![x], Real { rate: 20.0 + 0.5 * (i % 2) as f64, effective_games: 10_000.0 })).collect();
            assert!(fit(&flat).is_none() && loo_error(&flat).is_none(), "constant {x}");
        }
    }

    #[test]
    fn a_fit_measures_the_predictors_own_error_despite_thin_precons() {
        // The predictor misses each precon by three points either way: a variance of about 9.
        let points = |thin: usize| -> Vec<(Vec<f64>, Real)> {
            (0..60)
                .map(|i| {
                    let x = (i % 10) as f64;
                    let games = if i < thin { 15.0 } else { 3000.0 };
                    (vec![x], Real { rate: 15.0 + x + [3.0, -3.0][(i / 10) % 2], effective_games: games })
                })
                .collect()
        };
        let clean = fit(&points(0)).unwrap();
        assert!(clean.variance > 7.0 && clean.variance < 11.0, "{}", clean.variance);
        // Twenty barely played precons, whose noise averaged in would read as no error at all.
        let pts = points(20);
        let average_noise = pts.iter().map(|(_, r)| r.variance()).sum::<f64>() / 60.0;
        assert!(average_noise > 20.0, "{average_noise}");
        let mixed = fit(&pts).unwrap();
        assert!(mixed.variance > 4.0 && mixed.variance < 11.0, "{}", mixed.variance);
    }

    #[test]
    fn leave_one_out_variance_weighs_noise_like_the_error() {
        // A few thinly played precons with large sampling noise beside many well-played ones.
        let pts: Vec<(Vec<f64>, Real)> = (0..20)
            .map(|i| {
                let x = i as f64;
                let games = if i % 5 == 0 { 15.0 } else { 3000.0 };
                (vec![x], Real { rate: 15.0 + x + [2.0, -2.0][i % 2], effective_games: games })
            })
            .collect();
        let error = loo_error(&pts).unwrap();
        let plain_noise = pts.iter().map(|(_, r)| r.variance()).sum::<f64>() / 20.0;
        assert!(plain_noise > error, "the unweighted noise would wipe the error out: {plain_noise} vs {error}");
        assert!(loo_variance(&pts).unwrap() > 2.0, "the weighted noise leaves the real spread: {:?}", loo_variance(&pts));
    }

    #[test]
    fn spearman_handles_ties_and_order() {
        assert_eq!(spearman(&[1., 2., 3.], &[10., 20., 30.]), Some(1.0));
        assert_eq!(spearman(&[1., 2., 3.], &[30., 20., 10.]), Some(-1.0));
        assert!(spearman(&[1., 1., 1.], &[1., 2., 3.]).is_none());
        assert!(spearman(&[1., 2.], &[1., 2.]).is_none());
    }

    #[test]
    fn combine_weights_by_precision() {
        let m = Mapping {
            intercept: 25.0,
            slope: 10.0,
            sim_variance: 4.0,
            precons: 10,
        };
        let real = Real {
            rate: 20.0,
            effective_games: 400.0,
        }; // variance 4
        let (rate, var) = combine(Some(real), Some(1.0), Some(&m)).unwrap();
        assert!((rate - 22.5).abs() < 0.02 && (var - 2.0).abs() < 0.01, "{rate} {var}");
        assert_eq!(combine(None, Some(1.0), Some(&m)), Some((25.0, 4.0)));
        let (alone, v) = combine(Some(real), None, None).unwrap();
        assert!(alone == 20.0 && (v - 4.0).abs() < 0.03);
        assert!(combine(None, None, None).is_none());
    }

    #[test]
    fn a_boundary_rate_on_few_games_is_not_exact() {
        let zero = Real {
            rate: 0.0,
            effective_games: 40.0,
        };
        // About 2.3 points of standard error, not ~0.
        assert!(zero.variance().sqrt() > 2.0, "{}", zero.variance());
        let full = Real {
            rate: 100.0,
            effective_games: 40.0,
        };
        assert!((full.variance() - zero.variance()).abs() < 1e-9);
    }

    #[test]
    fn meta_rank_v1_ranks_raw_strength_even_when_the_mapping_is_negative() {
        // Real rates and simulated strengths run in opposite directions: v1's even split ties every deck.
        let cases: Vec<Case> = (0..10)
            .map(|i| Case {
                precon: format!("p{i}"),
                train: Some(Real {
                    rate: 15.0 + i as f64,
                    effective_games: 300.0,
                }),
                holdout: Some((15.0 + i as f64, 200)),
                sim: Some(((9 - i) as f64 / 4.0).exp()),
            })
            .collect();
        let e = evaluate(&cases);
        let v1 = e.scores.iter().find(|s| s.predictor.starts_with("meta rank v1")).unwrap();
        assert!(v1.spearman.is_none(), "every deck ties, so there's no ranking: {:?}", v1.spearman);
    }

    #[test]
    fn an_informative_simulation_passes_and_noise_does_not() {
        // Pre-split real rates are noisy; a simulation that tracks the truth should help.
        let noise = [
            3.0, -3.0, 2.5, -2.5, 3.5, -3.5, 2.0, -2.0, 3.0, -3.0, 2.5, -2.5, 3.5, -3.5, 2.0, -2.0,
        ];
        let good: Vec<Case> = (0..16)
            .map(|i| {
                let truth = 15.0 + i as f64;
                case(i, truth, noise[i], ((truth - 25.0) / 8.0).exp())
            })
            .collect();
        let e = evaluate(&good);
        assert_eq!(e.cases, 16);
        assert!(e.gate_passed, "{}", e.verdict);
        // The held-out rates are noisy, but the simulation ranks them better than the noisy early rates do.
        assert!(e.scores[1].spearman.unwrap() > e.scores[0].spearman.unwrap(), "{:?}", e.scores);

        // Exact pre-split rates and a simulation unrelated to them: nothing for v2 to add.
        let scrambled = [7, 2, 13, 0, 9, 15, 4, 11, 1, 14, 6, 3, 12, 8, 5, 10];
        let bad: Vec<Case> = (0..16)
            .map(|i| {
                let truth = 15.0 + i as f64;
                Case {
                    precon: format!("p{i}"),
                    train: Some(Real {
                        rate: truth,
                        effective_games: 300.0,
                    }),
                    holdout: Some((truth + noise[i], 200)),
                    sim: Some(((scrambled[i] as f64 - 8.0) / 8.0).exp()),
                }
            })
            .collect();
        let e = evaluate(&bad);
        assert!(!e.gate_passed, "{}", e.verdict);
    }

    #[test]
    fn too_few_cases_say_so() {
        let few: Vec<Case> = (0..5).map(|i| case(i, 20.0 + i as f64, 1.0, 1.0 + i as f64)).collect();
        let e = evaluate(&few);
        assert!(!e.gate_passed && e.scores.is_empty());
        assert!(e.verdict.contains("Too few"));
    }
}
