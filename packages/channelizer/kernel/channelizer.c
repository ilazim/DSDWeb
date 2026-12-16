// SPDX-License-Identifier: GPL-3.0-or-later
// Overlap-save channelizer kernel: one shared forward FFT per block, then per carrier a bin gather, a real mask,
// a small inverse FFT, and a phase correction. Standalone wasm (no JS glue, no pthreads, no dsd-neo), SIMD only.
//
// Geometry (set by the host): n input points per block, nOut points per carrier. A block holds n samples of which the
// first n/5 are carried over from the previous block (overlap-save). Each carrier keeps the middle 4*nOut/5 outputs
// and 16 guard samples on each side for fractional resampling. The zero-phase FIR fits inside the remaining halo.
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if !defined(__wasm_simd128__)
#error "channelizer.c needs -msimd128"
#endif
#include <wasm_simd128.h>

#define CH_ABI 2
#define MAX_STAGES 24
#define GUARD 16
#define TWO_PI 6.283185307179586

typedef v128_t cv; // two complex floats: re0 im0 re1 im1

static inline __attribute__((always_inline)) cv ld(const float* p, int wide) {
  return wide ? wasm_v128_load(p) : wasm_v128_load64_zero(p);
}
static inline __attribute__((always_inline)) void st(float* p, cv v, int wide) {
  if (wide) wasm_v128_store(p, v);
  else wasm_v128_store64_lane(p, v, 0);
}
static inline cv cadd(cv a, cv b) { return wasm_f32x4_add(a, b); }
static inline cv csub(cv a, cv b) { return wasm_f32x4_sub(a, b); }
static inline cv cscale(cv a, float k) { return wasm_f32x4_mul(a, wasm_f32x4_splat(k)); }
// a * (-i): (re, im) -> (im, -re)
static inline cv mul_ni(cv a) {
  return wasm_f32x4_mul(wasm_i32x4_shuffle(a, a, 1, 0, 3, 2), wasm_f32x4_make(1.0f, -1.0f, 1.0f, -1.0f));
}
// a * (+i): (re, im) -> (-im, re)
static inline cv mul_pi(cv a) {
  return wasm_f32x4_mul(wasm_i32x4_shuffle(a, a, 1, 0, 3, 2), wasm_f32x4_make(-1.0f, 1.0f, -1.0f, 1.0f));
}

typedef struct { cv r; cv i; } tw_t; // twiddle as splat(wr) and (-wi, wi, -wi, wi)
static inline tw_t tw_load(const float* w) {
  tw_t t;
  t.r = wasm_f32x4_splat(w[0]);
  t.i = wasm_f32x4_make(-w[1], w[1], -w[1], w[1]);
  return t;
}
static inline cv cmulw(cv a, tw_t w) {
  return wasm_f32x4_add(wasm_f32x4_mul(a, w.r), wasm_f32x4_mul(wasm_i32x4_shuffle(a, a, 1, 0, 3, 2), w.i));
}

// Stockham autosort passes. For a pass of radix R over a length-n sequence with stride s and m = n/R:
//   y[q + s(R p + u)] = (sum_t x[q + s(p + t m)] W_R^(t u)) * W_n^(p u)
#define STAGE(NAME, R, ...)                                                                               \
  static inline __attribute__((always_inline)) void NAME##_body(const float* x, float* y, size_t s,      \
                                                                size_t m, size_t p, size_t q, int wide,  \
                                                                const tw_t* w) {                         \
    __VA_ARGS__                                                                                           \
  }                                                                                                       \
  static void NAME(const float* x, float* y, size_t s, size_t m, const float* tw) {                      \
    for (size_t p = 0; p < m; p++) {                                                                      \
      tw_t w[R > 1 ? R - 1 : 1];                                                                          \
      for (int u = 0; u < R - 1; u++) w[u] = tw_load(tw + 2 * (p * (R - 1) + (size_t)u));                 \
      size_t q = 0;                                                                                       \
      for (; q + 1 < s; q += 2) NAME##_body(x, y, s, m, p, q, 1, w);                                      \
      if (q < s) NAME##_body(x, y, s, m, p, q, 0, w);                                                     \
    }                                                                                                     \
  }

#define IN(t) ld(x + 2 * (q + s * (p + (t) * m)), wide)
#define OUT(u, v) st(y + 2 * (q + s * (R_ * p + (u))), (v), wide)

#define R_ 2
STAGE(stage2, 2, {
  cv a0 = IN(0), a1 = IN(1);
  OUT(0, cadd(a0, a1));
  OUT(1, cmulw(csub(a0, a1), w[0]));
})
#undef R_

#define R_ 3
STAGE(stage3, 3, {
  cv a0 = IN(0), a1 = IN(1), a2 = IN(2);
  cv t1 = cadd(a1, a2);
  cv t2 = csub(a0, cscale(t1, 0.5f));
  cv d = cscale(csub(a1, a2), 0.8660254037844386f);
  OUT(0, cadd(a0, t1));
  OUT(1, cmulw(cadd(t2, mul_ni(d)), w[0]));
  OUT(2, cmulw(cadd(t2, mul_pi(d)), w[1]));
})
#undef R_

#define R_ 4
STAGE(stage4, 4, {
  cv a0 = IN(0), a1 = IN(1), a2 = IN(2), a3 = IN(3);
  cv b0 = cadd(a0, a2), b1 = csub(a0, a2), b2 = cadd(a1, a3), b3 = mul_ni(csub(a1, a3));
  OUT(0, cadd(b0, b2));
  OUT(1, cmulw(cadd(b1, b3), w[0]));
  OUT(2, cmulw(csub(b0, b2), w[1]));
  OUT(3, cmulw(csub(b1, b3), w[2]));
})
#undef R_

#define R_ 5
STAGE(stage5, 5, {
  const float c1 = 0.30901699437494745f, c2 = -0.8090169943749475f;
  const float s1 = 0.9510565162951535f, s2 = 0.5877852522924731f;
  cv a0 = IN(0), a1 = IN(1), a2 = IN(2), a3 = IN(3), a4 = IN(4);
  cv t1 = cadd(a1, a4), t2 = cadd(a2, a3), t3 = csub(a1, a4), t4 = csub(a2, a3);
  cv b1 = cadd(a0, cadd(cscale(t1, c1), cscale(t2, c2)));
  cv b2 = cadd(a0, cadd(cscale(t1, c2), cscale(t2, c1)));
  cv d1 = cadd(cscale(t3, s1), cscale(t4, s2));
  cv d2 = csub(cscale(t3, s2), cscale(t4, s1));
  OUT(0, cadd(a0, cadd(t1, t2)));
  OUT(1, cmulw(cadd(b1, mul_ni(d1)), w[0]));
  OUT(2, cmulw(cadd(b2, mul_ni(d2)), w[1]));
  OUT(3, cmulw(cadd(b2, mul_pi(d2)), w[2]));
  OUT(4, cmulw(cadd(b1, mul_pi(d1)), w[3]));
})
#undef R_

typedef void (*stage_fn)(const float*, float*, size_t, size_t, const float*);

typedef struct {
  int n;
  int stages;
  int radix[MAX_STAGES];
  size_t stride[MAX_STAGES];
  size_t m[MAX_STAGES];
  const float* tw[MAX_STAGES];
  stage_fn fn[MAX_STAGES];
  float* twiddles;
} fft_t;

static int factorize(int n, int* radix) {
  int count = 0;
  while (n % 4 == 0) { radix[count++] = 4; n /= 4; if (count >= MAX_STAGES) return -1; }
  if (n % 2 == 0) { radix[count++] = 2; n /= 2; }
  while (n % 3 == 0) { radix[count++] = 3; n /= 3; if (count >= MAX_STAGES) return -1; }
  while (n % 5 == 0) { radix[count++] = 5; n /= 5; if (count >= MAX_STAGES) return -1; }
  return n == 1 ? count : -1;
}

static int fft_init(fft_t* f, int n) {
  memset(f, 0, sizeof *f);
  f->n = n;
  f->stages = factorize(n, f->radix);
  if (f->stages <= 0) return 0;
  size_t total = 0;
  int length = n;
  for (int i = 0; i < f->stages; i++) {
    int r = f->radix[i];
    total += (size_t)(length / r) * (size_t)(r - 1) * 2;
    length /= r;
  }
  f->twiddles = (float*)malloc(total * sizeof(float));
  if (!f->twiddles) return 0;
  float* cursor = f->twiddles;
  length = n;
  size_t stride = 1;
  for (int i = 0; i < f->stages; i++) {
    int r = f->radix[i];
    size_t m = (size_t)(length / r);
    f->stride[i] = stride;
    f->m[i] = m;
    f->tw[i] = cursor;
    f->fn[i] = r == 2 ? stage2 : r == 3 ? stage3 : r == 4 ? stage4 : stage5;
    for (size_t p = 0; p < m; p++) {
      for (int u = 1; u < r; u++) {
        double angle = -TWO_PI * (double)((p * (size_t)u) % (size_t)length) / (double)length;
        *cursor++ = (float)cos(angle);
        *cursor++ = (float)sin(angle);
      }
    }
    stride *= (size_t)r;
    length /= r;
  }
  return 1;
}

// Transforms `in` (read only) into `out`, using `scratch` for the intermediate passes. The last pass writes `out`.
static void fft_run(const fft_t* f, const float* in, float* out, float* scratch) {
  const float* src = in;
  for (int i = 0; i < f->stages; i++) {
    float* dst = ((f->stages - 1 - i) & 1) ? scratch : out;
    f->fn[i](src, dst, f->stride[i], f->m[i], f->tw[i]);
    src = dst;
  }
}

typedef struct {
  int n, nOut, lOut, keep0;
  fft_t big, small;
  float* x;          // n complex: the current block's input (history + new samples)
  float* spec;       // n complex: the most recent block's spectrum
  float* scratch;    // n complex
  float* gather;     // nOut complex
  float* small_out;  // nOut complex
  float* small_tmp;  // nOut complex
  float* out;        // lOut complex
  float* mask;       // nOut real gains
  uint8_t* cu8;      // 2n bytes staging
} plan_t;

int ch_abi(void) { return CH_ABI; }

void ch_plan_destroy(void* handle) {
  plan_t* p = (plan_t*)handle;
  if (!p) return;
  free(p->big.twiddles);
  free(p->small.twiddles);
  free(p->x);
  free(p->spec);
  free(p->scratch);
  free(p->gather);
  free(p->small_out);
  free(p->small_tmp);
  free(p->out);
  free(p->cu8);
  free(p->mask);
  free(p);
}

void* ch_plan_create(int n, int nOut) {
  if (n < 20 || nOut < 200 || n % 5 != 0 || nOut % 10 != 0 || nOut > n) return 0;
  plan_t* p = (plan_t*)calloc(1, sizeof *p);
  if (!p) return 0;
  p->n = n;
  p->nOut = nOut;
  p->lOut = nOut / 5 * 4 + 2 * GUARD;
  p->keep0 = nOut / 10 - GUARD;
  if (!fft_init(&p->big, n) || !fft_init(&p->small, nOut)) { ch_plan_destroy(p); return 0; }
  size_t big = (size_t)n * 2 * sizeof(float), small = (size_t)nOut * 2 * sizeof(float);
  p->x = (float*)calloc(1, big);
  p->spec = (float*)malloc(big);
  p->scratch = (float*)malloc(big);
  p->gather = (float*)malloc(small);
  p->small_out = (float*)malloc(small);
  p->small_tmp = (float*)malloc(small);
  p->out = (float*)calloc((size_t)p->lOut * 2, sizeof(float));
  p->mask = (float*)malloc((size_t)nOut * sizeof(float));
  p->cu8 = (uint8_t*)malloc((size_t)n * 2);
  if (!p->x || !p->spec || !p->scratch || !p->gather || !p->small_out || !p->small_tmp || !p->out
      || !p->cu8 || !p->mask) {
    ch_plan_destroy(p);
    return 0;
  }
  return p;
}

uint8_t* ch_plan_input_cu8(void* handle) { return ((plan_t*)handle)->cu8; }

float* ch_plan_mask(void* handle) { return ((plan_t*)handle)->mask; }
float* ch_plan_output(void* handle) { return ((plan_t*)handle)->out; }
float* ch_plan_spectrum(void* handle) { return ((plan_t*)handle)->spec; }

static void shift_history(plan_t* p, int count) {
  if (count < p->n) memmove(p->x, p->x + 2 * (size_t)count, (size_t)(p->n - count) * 2 * sizeof(float));
}

// Appends `count` complex samples from the cu8 staging buffer: (byte - 127.5) / 127.5, the decoder's widening.
void ch_plan_load_cu8(void* handle, int count) {
  plan_t* p = (plan_t*)handle;
  if (count < 0 || count > p->n) return;
  shift_history(p, count);
  float* dst = p->x + 2 * (size_t)(p->n - count);
  const uint8_t* src = p->cu8;
  const float inv = 1.0f / 127.5f;
  for (size_t i = 0, total = (size_t)count * 2; i < total; i++) dst[i] = ((float)src[i] - 127.5f) * inv;
}

void ch_plan_forward(void* handle) {
  plan_t* p = (plan_t*)handle;
  fft_run(&p->big, p->x, p->spec, p->scratch);
}

// Extracts one carrier from the most recent spectrum into the output
// buffer. `mask` holds nOut real gains in FFT bin order, already scaled by 1/n. The inverse FFT is the forward FFT of
// the conjugate, so the gather conjugates and the final rotation conjugates back.
//   out[i] = conj(F[keep0 + i]) * exp(j 2 pi (startCycles + stepCycles i))
void ch_plan_extract(void* handle, int k0, double startCycles, double stepCycles) {
  plan_t* p = (plan_t*)handle;
  const float* spec = p->spec;
  const float* mask = p->mask;
  const int n = p->n, nOut = p->nOut, half = nOut / 2;
  int index = k0 % n;
  if (index < 0) index += n;
  // Bin j holds frequency (j < half ? j : j - nOut) bins from the carrier's nearest bin.
  int source = index;
  for (int j = 0; j < half; j++) {
    float m = mask[j];
    p->gather[2 * j] = spec[2 * (size_t)source] * m;
    p->gather[2 * j + 1] = -spec[2 * (size_t)source + 1] * m;
    if (++source == n) source = 0;
  }
  source = index - half;
  if (source < 0) source += n;
  for (int j = half; j < nOut; j++) {
    float m = mask[j];
    p->gather[2 * j] = spec[2 * (size_t)source] * m;
    p->gather[2 * j + 1] = -spec[2 * (size_t)source + 1] * m;
    if (++source == n) source = 0;
  }
  fft_run(&p->small, p->gather, p->small_out, p->small_tmp);
  for (int i = 0; i < p->lOut; i++) {
    double cycles = startCycles + stepCycles * (double)i;
    cycles -= floor(cycles);
    float angle = (float)(TWO_PI * cycles);
    float c = cosf(angle), s = sinf(angle);
    float fr = p->small_out[2 * (size_t)(p->keep0 + i)], fi = p->small_out[2 * (size_t)(p->keep0 + i) + 1];
    p->out[2 * i] = fr * c + fi * s;
    p->out[2 * i + 1] = fr * s - fi * c;
  }
}
