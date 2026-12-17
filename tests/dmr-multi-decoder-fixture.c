// SPDX-License-Identifier: GPL-3.0-or-later
// Reuse the upstream DMR fixture generator's CRC, BPTC, CACH and modulation.
#define main dmr_voice_fixture_main
#include "dmr_synth.c"
#undef main

int
main(int argc, char** argv) {
    const int next = argc == 2 && strcmp(argv[1], "span-next") == 0;
    const int span = next || (argc == 2 && strcmp(argv[1], "span") == 0);
    if (!span && (argc != 2 || strcmp(argv[1], "control") != 0)) {
        return dmr_voice_fixture_main(argc, argv);
    }
    enum { max_bursts = 96, lead = 960 };
    const int bursts = span ? max_bursts : 48;
    /* Keep the fixture's stack small even when main delegates to the upstream voice generator. */
    static int symbols[lead + max_bursts * SYMBOLS_PER_SLOT];
    for (int i = 0; i < lead; i++) {
        symbols[i] = rand_dibit();
    }
    for (int i = 0; i < bursts; i++) {
        // Tier III group grant: LPCN 3, slot 2, target 100, source 1001.
        // Connect Plus group grant: LCN 5, slot 1, target 300, source 2001.
        uint8_t tier3[12] = {0xb1, 0, 0, 0x38, 0, 0, 100, 0, 3, 0xe9, 0, 0};
        uint8_t connect[12] = {0x83, 6, 0, 7, 0xd1, 0, 1, 0x2c, 0x50, 2, 0, 0};
        uint8_t* bytes = i & 1 ? tier3 : connect;
        if (span) {
            /* One Tier III site grants both slots of LPCN 3 and slot 1 of LPCN 5. */
            const int call = i % 3;
            bytes = tier3;
            tier3[3] = next ? 7 << 4 : (uint8_t)((call == 2 ? 5 : 3) << 4 | (call == 1 ? 8 : 0));
            tier3[6] = next ? 103 : (uint8_t)(100 + call);
            tier3[9] = next ? 0xec : (uint8_t)(0xe9 + call);
        }
        uint8_t bits[96];
        bytes_to_bits(bytes, 12, bits);
        const uint16_t check = (uint16_t)(crc_ccitt80(bits) ^ 0xa5a5);
        bytes[10] = (uint8_t)(check >> 8);
        bytes[11] = (uint8_t)check;
        bytes_to_bits(bytes, 12, bits);
        g_cach_period = i;
        build_data_burst(i & 1, 1, 3, bits, 0, &symbols[lead + i * SYMBOLS_PER_SLOT]);
    }
    size_t count = 0;
    float* samples = modulate(symbols, lead + bursts * SYMBOLS_PER_SLOT, &count);
    FILE* file = fopen("control.wav", "wb");
    if (!file) {
        die("cannot open the control fixture");
    }
    write_wav(file, samples, count, 0.0);
    free(samples);
    return 0;
}
