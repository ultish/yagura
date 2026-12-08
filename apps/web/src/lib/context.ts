export const contextShown = (stored: number, logPeak: number): number => (stored > 0 ? stored : logPeak);

export const contextUsed = (used: number, format: (n: number) => string): string => (used > 0 ? format(used) : "–");
