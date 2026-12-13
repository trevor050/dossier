/** Record an event at time `at` (ms since the epoch: when it happened, not when a module processed it). */
export type Track = (type: string, data: Record<string, unknown>, at: number) => void;
