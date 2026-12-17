//! Streaming mono resampler: linear interpolation, with a low-pass in front when downsampling.
//! Good enough for speech at 16 kHz; keeps us off a heavy resampling crate.

#[derive(Clone, Copy, Default)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl Biquad {
    /// RBJ cookbook low-pass, Q = 0.707.
    fn lowpass(cutoff: f64, rate: f64) -> Self {
        let w = 2.0 * std::f64::consts::PI * cutoff / rate;
        let alpha = w.sin() / (2.0 * std::f64::consts::FRAC_1_SQRT_2);
        let cos = w.cos();
        let a0 = 1.0 + alpha;
        Biquad {
            b0: ((1.0 - cos) / 2.0 / a0) as f32,
            b1: ((1.0 - cos) / a0) as f32,
            b2: ((1.0 - cos) / 2.0 / a0) as f32,
            a1: (-2.0 * cos / a0) as f32,
            a2: ((1.0 - alpha) / a0) as f32,
            ..Default::default()
        }
    }

    fn run(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

pub struct Resampler {
    step: f64,
    t: f64,
    prev: f32,
    lp: Option<[Biquad; 2]>,
}

impl Resampler {
    pub fn new(in_rate: u32, out_rate: u32) -> Self {
        let lp = (in_rate > out_rate).then(|| {
            let f = Biquad::lowpass(0.45 * out_rate as f64, in_rate as f64);
            [f, f]
        });
        Resampler { step: in_rate as f64 / out_rate as f64, t: 0.0, prev: 0.0, lp }
    }

    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        for &x in input {
            let x = match &mut self.lp {
                Some([a, b]) => b.run(a.run(x)),
                None => x,
            };
            // Emit every output sample that falls between `prev` (t=0) and `x` (t=1).
            while self.t < 1.0 {
                out.push(self.prev + (x - self.prev) * self.t as f32);
                self.t += self.step;
            }
            self.t -= 1.0;
            self.prev = x;
        }
    }
}
