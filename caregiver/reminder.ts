/**
 * The phone's own daily reminder to look (KV-43), as the shell gives it. The phone sets it and
 * shows it by itself: no server sends it, and it cannot say whether there is anything to see.
 */
export interface DailyReminder {
  read(): Promise<Reminding>
  /** At `at`, every day, as an `<input type="time">` has it: `18:00`. */
  set(at: string): Promise<Reminding>
  off(): Promise<Reminding>
}

export interface Reminding {
  /** Null when it is off. */
  at: string | null
  /** Whether the phone would show it. Set and not allowed, it never appears. */
  allowed: boolean
}
