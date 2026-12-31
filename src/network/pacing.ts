/** A separate, bounded send budget for each authenticated link. The receiver still enforces
 * its own limit across every operation and cannot rely on senders to cooperate. */
export class LinkBudget {
  private next = 0
  private rate = 120
  private get burst() {
    return Math.max(1, Math.min(8, Math.floor(this.rate / 10)))
  }
  private get interval() {
    // Allow short bursts at startup, leaving headroom for discovery, tasks and explicit pings.
    return 60000 / Math.max(1, Math.floor(this.rate * 0.95) - this.burst + 1)
  }
  readyAt() {
    return Math.ceil(this.next - (this.burst - 1) * this.interval)
  }
  /** Both record and readyAt use elapsed milliseconds from the same monotonic time source. */
  record(now: number, reported: unknown) {
    if (
      typeof reported === "number" &&
      Number.isSafeInteger(reported) &&
      reported >= 1 &&
      reported <= 3600 &&
      reported !== this.rate
    ) {
      this.rate = reported
      this.next = 0
    }
    this.next = Math.max(now, this.next) + this.interval
  }
}
