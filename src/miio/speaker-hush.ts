/** TrackFerry-compatible MIoT hush capabilities by Xiaomi speaker hardware model. */
export interface SpeakerHushSpec {
  muteSiid: 2;
  mutePiid: 2;
  pauseSiid: number;
  pauseAiid: number;
}

export interface SpeakerState {
  muted: boolean;
  volume: number;
  /** false means this model/state was handled with volume-only fallback. */
  muteManaged: boolean;
}

const SPEAKER_HUSH_SPECS: Record<string, SpeakerHushSpec> = {
  OH2P: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 3 },
  OH2:  { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 3 },
  L05B: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 3 },
  L05C: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 3 },
  L15A: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 3 },
  L16A: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 3 },
  L17A: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 3 },
  LX04: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 2 },
  LX05: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 2 },
  LX5A: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 2 },
  L04M: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 2 },
  L06A: { muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 2 },
  X08A: { muteSiid: 2, mutePiid: 2, pauseSiid: 4, pauseAiid: 2 },
  // 小米 AI 音箱在设备列表中可能返回 S12 或 S12A，沿用 TrackFerry 的 S12 MIoT profile。
  S12:  { muteSiid: 2, mutePiid: 2, pauseSiid: 4, pauseAiid: 1 },
  S12A: { muteSiid: 2, mutePiid: 2, pauseSiid: 4, pauseAiid: 1 },
  LX01: { muteSiid: 2, mutePiid: 2, pauseSiid: 4, pauseAiid: 1 },
  L7A:  { muteSiid: 2, mutePiid: 2, pauseSiid: 4, pauseAiid: 1 },
};

/** Returns null for models where TrackFerry deliberately avoids MIoT mute/pause (e.g. LX06). */
export function getSpeakerHushSpec(hardware: string): SpeakerHushSpec | null {
  return SPEAKER_HUSH_SPECS[(hardware || '').trim().toUpperCase()] || null;
}

/** Models such as LX06 still obey volume=0, but lifting MIoT mute can drop their stream. */
export function usesVolumeOnlyHush(hardware: string): boolean {
  return getSpeakerHushSpec(hardware) === null;
}
