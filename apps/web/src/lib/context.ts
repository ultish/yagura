import { tokens } from "./format";

// The stored peak, which may be yagura's estimate; the log's peak is only what the model endpoint itself reported.
export const contextShown = (stored: number, estimated: boolean, logPeak: number): { peak: number; estimated: boolean } =>
  stored > 0 ? { peak: stored, estimated } : { peak: logPeak, estimated: false };

export const contextText = (peak: number, estimated: boolean): string => (peak > 0 ? `${estimated ? "≈" : ""}${tokens(peak)}` : "–");
