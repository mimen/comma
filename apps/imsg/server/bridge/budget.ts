import type { OverlayDb } from "../db";

/** Person summaries Convex queues a day; each is one cheap-model call. */
export const PERSON_SUMMARY_DAILY_CAP = 100;
export const PERSON_SUMMARY_BUDGET = { key: "person_summary_budget", cap: PERSON_SUMMARY_DAILY_CAP } as const;

/** The day's count of background model calls, kept in the Overlay so a restart does not reset it. */
export class PrecomputeBudget {
  private day = "";
  private generatedToday = 0;
  private lastAt: number | null = null;
  private key: string;
  private cap: number;

  constructor(
    private db: Pick<OverlayDb, "getAiMeta" | "setAiMeta">,
    private now: () => number = Date.now,
    { key, cap }: { key: string; cap: number } = PERSON_SUMMARY_BUDGET,
  ) {
    this.key = key;
    this.cap = cap;
    const saved = db.getAiMeta(key);
    if (!saved) return;
    try {
      const budget: unknown = JSON.parse(saved);
      if (budget && typeof budget === "object" && "day" in budget && typeof budget.day === "string" &&
        "generatedToday" in budget && typeof budget.generatedToday === "number" && Number.isSafeInteger(budget.generatedToday) && budget.generatedToday >= 0) {
        this.day = budget.day;
        this.generatedToday = budget.generatedToday;
        if ("lastAt" in budget && typeof budget.lastAt === "number") this.lastAt = budget.lastAt;
      } else throw new Error("invalid budget");
    } catch (error) {
      // An unreadable budget spends nothing more today rather than risk a second day's worth.
      console.error(`comma ai ${key}: ${String(error)}`);
      this.day = this.today();
      this.generatedToday = this.cap;
    }
  }

  /** Spends one call; false once today's cap is spent. */
  take(): boolean {
    this.resetDay();
    if (this.generatedToday >= this.cap) return false;
    this.generatedToday++;
    this.lastAt = this.now();
    this.save();
    return true;
  }

  health() {
    this.resetDay();
    return { generatedToday: this.generatedToday, cap: this.cap, lastAt: this.lastAt };
  }

  private today(): string { return new Date(this.now()).toISOString().slice(0, 10); }

  private resetDay(): void {
    const day = this.today();
    if (day === this.day) return;
    this.day = day;
    this.generatedToday = 0;
    this.save();
  }

  private save(): void {
    this.db.setAiMeta(this.key, JSON.stringify({ day: this.day, generatedToday: this.generatedToday, lastAt: this.lastAt }));
  }
}
