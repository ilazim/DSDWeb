# Supported digital voice protocols and inputs

The DSDWeb browser decoder ships several digital radio presets. Choose an **Input** for the kind of samples you have, then choose a **Mode** for the signal you expect. A preset makes a decoder available; trunk following, live reception and testing depend on the input and the system. The private [headless receiver](HEADLESS_RECEIVER.md#set-up-lan-and-play-a-first-call) has its own input and clear-audio scope.

## Pick a preset

| Preset | Notes and examples |
| --- | --- |
| **Auto** | A starting point when you don't know the signal. If you do know it, choose its preset. Select **TETRA** explicitly for TETRA signals. |
| **DMR** | One preset for conventional Tier II and compatible Tier III trunked systems. Start with the [DMR voice replay](DMR.md#try-clear-dmr-voice-without-hardware) or read the live setup. |
| **P25 Phase 1**, **P25 Phase 2** | Choose the format of the signal you are actually monitoring. [P25 examples](P25.md) include Phase 1 voice and control plus Phase 2 signalling. |
| **NXDN48**, **NXDN96** | The two NXDN variants. Choose the one matching the channel. Both have upstream engine replay cases. |
| **D-STAR**, **YSF**, **dPMR**, **M17** | Separate presets with engine fixtures. For a known recording, use its own mode rather than relying on Auto. |
| **EDACS**, **ProVoice** | Separate presets. The engine tests check an EDACS site ID and ProVoice voice frames; these tests do not establish a complete live trunking workflow. |
| **TETRA** | Requires **I/Q replay**, **RTL-SDR**, or a **Network bridge** carrying `rtl_tcp` I/Q. WAV, microphone/line-in, and the bridge's PCM modes are audio inputs and cannot supply the needed I/Q. |

## Decide what you're testing

- **Decode a recording:** use a raw digital-signal WAV or an I/Q capture with its matching sidecar. A control sample can show network information without speech. Start with the [quick start](QUICK_START.md).
- **Listen to one conventional channel:** use the [live input guide](RTL_SDR.md) and tune the SDR or source radio to the channel carrying voice. This does not require automatic retuning.
- **Follow a trunked system:** start on its control channel with a tunable live source and configure its channel map and group list where needed. The main RTL-SDR receiver's **Simultaneous trunking** option is available with DMR and P25 Phase 1/2. It follows only grants within the captured span. Live fixed-span evidence is for DMR; P25 in-span voice following is not yet verified on air.
- **Listen from another device:** use the [web Remote client](RECEIVER_SHARING.md#join-and-listen) or [native Android Remote](ANDROID.md). The invited receiver runs the decoder and sends the allowed audio and data.

The [production README](../../README.md) lists shipped features, the [engine fixture tests](https://github.com/ilazim/DSDWeb/blob/main/tests/engine.test.mjs) show what each case checks, and the [status page](https://github.com/ilazim/DSDWeb/wiki/Status-and-Roadmap) tracks browser, network and hardware limits. Use clear fixtures or traffic you are authorized to monitor.
