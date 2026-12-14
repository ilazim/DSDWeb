#include <emscripten.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <rtl-sdr.h>

#ifdef __cplusplus
extern "C"
#endif
EMSCRIPTEN_KEEPALIVE int
run_counter_test(uint32_t rate, double duration_ms) {
    rtlsdr_dev_t* device = NULL;
    int result = rtlsdr_open(&device, 0);
    if (result < 0) {
        fprintf(stderr, "rtlsdr_open: %d\n", result);
        return result;
    }
    if ((result = rtlsdr_set_sample_rate(device, rate)) < 0
        || (result = rtlsdr_set_freq_correction(device, 46)) < 0
        || (result = rtlsdr_set_center_freq(device, 390450000U)) < 0
        || (result = rtlsdr_set_tuner_gain_mode(device, 1)) < 0
        || (result = rtlsdr_set_tuner_gain(device, 280)) < 0
        || (result = rtlsdr_set_testmode(device, 1)) < 0
        || (result = rtlsdr_reset_buffer(device)) < 0) {
        fprintf(stderr, "RTL-SDR setup: %d\n", result);
        rtlsdr_close(device);
        return result;
    }
    uint8_t buffer[32768];
    unsigned long long bytes = 0, missing = 0, discontinuities = 0;
    int next = -1;
    const double start = emscripten_get_now();
    double now;
    do {
        int read = 0;
        result = rtlsdr_read_sync(device, buffer, sizeof(buffer), &read);
        if (result < 0 || read <= 0) break;
        for (int i = 0; i < read; ++i) {
            if (next >= 0 && buffer[i] != next) {
                missing += (uint8_t)(buffer[i] - next);
                ++discontinuities;
            }
            next = (buffer[i] + 1) & 255;
        }
        bytes += (unsigned)read;
        now = emscripten_get_now();
    } while (now - start < duration_ms);
    now = emscripten_get_now();
    printf("{\"tuner\":%d,\"rate\":%u,\"frequencyReadbackHz\":%u,\"gainReadbackTenthsDb\":%d,\"ppm\":%d,\"seconds\":%.6f,\"bytes\":%llu,"
           "\"expectedNominalBytes\":%.0f,\"counterMissingModulo\":%llu,\"counterDiscontinuities\":%llu}\n",
           rtlsdr_get_tuner_type(device), rtlsdr_get_sample_rate(device), rtlsdr_get_center_freq(device),
           rtlsdr_get_tuner_gain(device), rtlsdr_get_freq_correction(device), (now - start) / 1000.0, bytes,
           2.0 * rate * (now - start) / 1000.0, missing, discontinuities);
    rtlsdr_close(device);
    return result;
}
