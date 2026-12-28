export class AudioRingBuffer {
  readonly sampleRate: number;
  private readonly data: Float32Array;
  private writePos = 0;
  private totalWritten = 0;

  constructor(sampleRate: number, seconds: number) {
    this.sampleRate = sampleRate;
    this.data = new Float32Array(Math.max(1, Math.ceil(sampleRate * seconds)));
  }

  get capacitySamples(): number {
    return this.data.length;
  }

  get availableSeconds(): number {
    return Math.min(this.data.length, this.totalWritten) / this.sampleRate;
  }

  push(chunk: Float32Array): void {
    if (chunk.length === 0) return;
    let offset = 0;
    while (offset < chunk.length) {
      const remaining = chunk.length - offset;
      const room = this.data.length - this.writePos;
      const count = Math.min(remaining, room);
      this.data.set(chunk.subarray(offset, offset + count), this.writePos);
      this.writePos = (this.writePos + count) % this.data.length;
      offset += count;
      this.totalWritten += count;
    }
  }

  latestSamples(seconds: number): Float32Array {
    const wanted = Math.max(0, Math.floor(seconds * this.sampleRate));
    const count = Math.min(wanted, this.data.length, this.totalWritten);
    const out = new Float32Array(count);
    if (count === 0) return out;
    let start = (this.writePos - count) % this.data.length;
    if (start < 0) start += this.data.length;
    const first = Math.min(count, this.data.length - start);
    out.set(this.data.subarray(start, start + first), 0);
    if (first < count) {
      out.set(this.data.subarray(0, count - first), first);
    }
    return out;
  }

  clear(): void {
    this.writePos = 0;
    this.totalWritten = 0;
    this.data.fill(0);
  }
}
