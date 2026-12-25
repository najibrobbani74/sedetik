/** Audio is 16 kHz mono PCM16 in 20 ms frames. One paid second is 50 frames. */
export const SAMPLE_RATE = 16_000;
export const FRAMES_PER_SECOND = 50;
export const FRAME_BYTES = (SAMPLE_RATE / FRAMES_PER_SECOND) * 2;
